import express from "express";
import basicAuth from "basic-auth";
import path from "path";
import { fileURLToPath } from "url";
import { google } from "googleapis";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = process.env.PORT || 80;

/* =======================
   AUTH (login do portal)
======================= */
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASS = process.env.ADMIN_PASS || "";

function requireLogin(req, res, next) {
    const creds = basicAuth(req);
    if (!creds || creds.name !== ADMIN_USER || creds.pass !== ADMIN_PASS) {
        res.set("WWW-Authenticate", 'Basic realm="Acesso restrito"');
        return res.status(401).send("Auth required");
    }
    next();
}

/* =======================
   GOOGLE SHEETS
======================= */
function getSheetsClient() {
    if (!process.env.GOOGLE_SA_JSON_B64) {
        throw new Error("GOOGLE_SA_JSON_B64 não definido nas variáveis de ambiente.");
    }

    const sa = JSON.parse(
        Buffer.from(process.env.GOOGLE_SA_JSON_B64, "base64").toString("utf8")
    );

    const auth = new google.auth.JWT({
        email: sa.client_email,
        key: sa.private_key,
        scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });

    return google.sheets({ version: "v4", auth });
}

// Planilha mestra
const EVENTS_DB_SHEET_ID = process.env.EVENTS_DB_SHEET_ID;
const EVENTS_DB_TAB = process.env.EVENTS_DB_TAB || "Eventos";
const ACTIVE_STATUS = "active";

// Cache simples
let eventsCache = null;
let eventsCacheAt = 0;
const CACHE_TTL = 60 * 1000; // 60s

async function loadEvents() {
    if (!EVENTS_DB_SHEET_ID) {
        throw new Error("EVENTS_DB_SHEET_ID não definido nas variáveis de ambiente.");
    }

    const now = Date.now();
    if (eventsCache && now - eventsCacheAt < CACHE_TTL) return eventsCache;

    const sheets = getSheetsClient();
    const resp = await sheets.spreadsheets.values.get({
        spreadsheetId: EVENTS_DB_SHEET_ID,
        range: `${EVENTS_DB_TAB}!A:E`,
    });

    const rows = resp.data.values || [];
    const map = new Map();

    for (let i = 1; i < rows.length; i++) {
        const eventCode = String(rows[i][0] || "").trim();
        const sheetId = String(rows[i][1] || "").trim();
        const tabName = String(rows[i][2] || "").trim();
        const status = String(rows[i][3] || "").trim().toLowerCase();

        if (eventCode && sheetId && tabName && status === ACTIVE_STATUS) {
            map.set(eventCode, { sheetId, tabName });
        }
    }

    eventsCache = map;
    eventsCacheAt = now;
    return map;
}

/* =======================
   APP
======================= */
const app = express();

function normHeader(h) {
    return String(h || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ")
        .replace(/[áàãâ]/g, "a")
        .replace(/[éèê]/g, "e")
        .replace(/[íìî]/g, "i")
        .replace(/[óòõô]/g, "o")
        .replace(/[úùû]/g, "u")
        .replace(/ç/g, "c");
}

function findColIndex(headers, candidates) {
    const norm = headers.map(normHeader);
    for (const c of candidates) {
        const idx = norm.indexOf(normHeader(c));
        if (idx !== -1) return idx; // 0-based
    }
    return -1;
}

function safeTabName(tabName) {
    // remove espaços/quebras invisíveis
    let name = String(tabName || "").trim();

    // se vier com aspas já ('...'), remove
    if (name.startsWith("'") && name.endsWith("'") && name.length >= 2) {
        name = name.slice(1, -1).trim();
    }

    // escapa aspas simples internas
    name = name.replace(/'/g, "''");

    return `'${name}'`;
}


app.use(express.json({ limit: "200kb" }));

// Protege scanner e API
app.use("/scan", requireLogin);
app.use("/api", requireLogin);

// Serve o scanner
app.use("/scan", express.static(path.join(__dirname, "scan")));

// Health
app.get("/", (_req, res) => res.send("OK"));

/* =======================
   CHECK-IN
======================= */
app.post("/api/checkin", async (req, res) => {
    try {
        const raw = String(req.body?.token || "").trim();
        const [eventCode, token] = raw.split("|").map((v) => (v || "").trim());

        if (!eventCode || !token) {
            return res.status(400).json({
                status: "INVALID",
                message: "QR inválido (formato EVENTO|TOKEN)",
            });
        }

        const events = await loadEvents();
        const ev = events.get(eventCode);
        if (!ev) {
            return res.status(400).json({
                status: "INVALID",
                message: "Evento inexistente ou inativo",
            });
        }

        const sheets = getSheetsClient();
        const safeTab = safeTabName(ev.tabName);
        console.log("TAB_RAW:", ev.tabName);
        console.log("TAB_SAFE:", safeTab);

        // Lê a planilha do evento
        const respEvent = await sheets.spreadsheets.values.get({
            spreadsheetId: ev.sheetId,
            range: `${safeTab}!A:Z`,
        });

        const rows = respEvent.data.values || [];
        if (rows.length < 2) {
            return res
                .status(400)
                .json({ status: "INVALID", message: "Aba sem dados." });
        }

        const headers = rows[0];

        const idxNome = findColIndex(headers, ["nome"]);
        const idxSobrenome = findColIndex(headers, ["sobrenome"]);
        const idxToken = findColIndex(headers, ["token"]);
        const idxStatus = findColIndex(headers, ["status"]);
        const idxChecked = findColIndex(headers, [
            "checkedat",
            "checked at",
            "checkedinat",
            "checked in at",
            "checkedin at",
        ]);

        if (idxToken === -1 || idxStatus === -1 || idxChecked === -1) {
            return res.status(400).json({
                status: "ERROR",
                message:
                    "Cabeçalho da planilha não tem token/status/checkedAt. (verifique se o Apps Script criou essas colunas)",
            });
        }

        // Procura linha pelo token
        let rowNumber = -1; // 1-based
        for (let i = 1; i < rows.length; i++) {
            const t = String(rows[i][idxToken] || "").trim();
            if (t === token) {
                rowNumber = i + 1;
                break;
            }
        }

        if (rowNumber === -1) {
            return res
                .status(404)
                .json({ status: "INVALID", message: "QR não encontrado." });
        }

        const currentStatus = String(rows[rowNumber - 1][idxStatus] || "").trim();
        const currentChecked = String(rows[rowNumber - 1][idxChecked] || "").trim();

        if (currentStatus === "CHECKED_IN") {
            return res.json({
                status: "ALREADY_USED",
                message: "QR já utilizado",
                time: currentChecked || "",
            });
        }

        const now = new Date().toLocaleString("pt-BR", {
            timeZone: "America/Sao_Paulo",
        });

        // Atualiza status + checkedAt (independe da ordem das colunas)
        const startCol = Math.min(idxStatus, idxChecked) + 1; // 1-based
        const endCol = Math.max(idxStatus, idxChecked) + 1;

        const updateRange = `${safeTab}!${col(startCol)}${rowNumber}:${col(
            endCol
        )}${rowNumber}`;

        const values = new Array(endCol - startCol + 1).fill("");
        values[(idxStatus + 1) - startCol] = "CHECKED_IN";
        values[(idxChecked + 1) - startCol] = now;

        await sheets.spreadsheets.values.update({
            spreadsheetId: ev.sheetId,
            range: updateRange,
            valueInputOption: "USER_ENTERED",
            requestBody: { values: [values] },
        });

        const nome = idxNome !== -1 ? rows[rowNumber - 1][idxNome] || "" : "";
        const sobrenome =
            idxSobrenome !== -1 ? rows[rowNumber - 1][idxSobrenome] || "" : "";

        return res.json({
            status: "OK",
            name: `${nome} ${sobrenome}`.trim(),
            time: now,
        });
    } catch (err) {
        console.error("CHECKIN_ERROR:", err?.message || err);
        return res.status(500).json({
            status: "ERROR",
            message: err?.message || "Erro interno",
        });
    }
});

function col(n) {
    let s = "";
    while (n > 0) {
        const m = (n - 1) % 26;
        s = String.fromCharCode(65 + m) + s;
        n = Math.floor((n - 1) / 26);
    }
    return s;
}

app.listen(PORT, () => {
    console.log(`🚀 Server rodando na porta ${PORT}`);
});
