const express = require("express");
const cors = require("cors");
const crypto = require("crypto");

const app = express();

// Render arkasında body limit önemli olabilir (foto büyük olabilir)
app.use(cors());
app.use(express.json({ limit: "25mb" })); // token endpoint vs.
app.use(express.raw({ type: "application/octet-stream", limit: "25mb" })); // upload binary

const PORT = process.env.PORT || 3000;

// Güvenlik için secret (Render'da ENV olarak koyacağız)
const APP_SECRET = process.env.APP_SECRET || "CHANGE_ME_SECRET";

// Token ömrü (ms) — 10 dakika
const TOKEN_TTL_MS = 10 * 60 * 1000;

// RAM’de kuyruk (basit). Render free restart olursa kaybolur.
const sessions = new Map();
/*
sessions[token] = {
  createdAt,
  expiresAt,
  queue: [ { id, filename, mime, bytesBase64, ts } ],
}
*/

function now() { return Date.now(); }

function newToken() {
  return crypto.randomBytes(18).toString("hex"); // 36 char
}

function cleanup() {
  const t = now();
  for (const [token, s] of sessions) {
    if (!s || s.expiresAt <= t) sessions.delete(token);
  }
}
setInterval(cleanup, 30 * 1000).unref();

// --------- 1) PC: Yeni token al (QR üretmek için) ---------
app.post("/api/new-token", (req, res) => {
  const { secret, clientId } = req.body || {};
  if (!secret || secret !== APP_SECRET) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }

  const token = newToken();
  const t = now();
  sessions.set(token, {
    createdAt: t,
    expiresAt: t + TOKEN_TTL_MS,
    queue: [],
    clientId: clientId || null
  });

  res.json({
    ok: true,
    token,
    expiresAt: t + TOKEN_TTL_MS
  });
});

// --------- 2) Telefon: Upload sayfası ---------
app.get("/t/:token", (req, res) => {
  const token = req.params.token;
  const s = sessions.get(token);
  if (!s || s.expiresAt <= now()) {
    return res.status(410).send("QR süresi dolmuş. PC'de QR'ı yenile.");
  }

  // Mobil sayfa
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(`<!doctype html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kiranda Foto Yükle</title>
<style>
  body{font-family:system-ui;margin:0;background:#f3f6fb;padding:18px}
  .card{background:#fff;border-radius:16px;padding:16px;box-shadow:0 12px 34px rgba(0,0,0,.10)}
  h3{margin:0 0 10px 0}
  .btn{width:100%;border:0;border-radius:12px;padding:14px;font-weight:800;font-size:16px}
  .muted{opacity:.75;font-size:13px}
  #st{margin-top:10px}
</style>
</head>
<body>
  <div class="card">
    <h3>📷 Fotoğraf çek / seç</h3>
    <p class="muted">Fotoğrafı seçtikten sonra “Yükle” de. Foto uygulamada ek olarak görünecek.</p>
    <input id="f" type="file" accept="image/*" capture="environment" style="width:100%;padding:12px 0">
    <button class="btn" style="background:#111827;color:white" onclick="send()">Yükle</button>
    <div id="st" class="muted"></div>
  </div>

<script>
async function send(){
  const inp = document.getElementById('f');
  if(!inp.files || inp.files.length===0) return;
  const file = inp.files[0];

  document.getElementById('st').innerText = "Yükleniyor...";

  const buf = await file.arrayBuffer();
  const r = await fetch("/api/upload/${token}", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Filename": file.name || "phone.jpg",
      "X-Mime": file.type || "image/jpeg"
    },
    body: buf
  });

  if(r.ok){
    document.getElementById('st').innerText = "✅ Gönderildi. PC uygulamasında ekler kısmına düştü.";
  }else{
    document.getElementById('st').innerText = "❌ Hata: " + r.status;
  }
}
</script>
</body>
</html>`);
});

// --------- 3) Telefon: Foto yükle ---------
app.post("/api/upload/:token", (req, res) => {
  const token = req.params.token;
  const s = sessions.get(token);
  if (!s || s.expiresAt <= now()) {
    return res.status(410).json({ ok: false, error: "expired" });
  }

  const filename = (req.header("X-Filename") || "phone.jpg").toString();
  const mime = (req.header("X-Mime") || "image/jpeg").toString();

  const buf = req.body; // raw
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) {
    return res.status(400).json({ ok: false, error: "no_file" });
  }

  // Kuyruğa ekle (PC çekecek)
  const id = crypto.randomBytes(10).toString("hex");
  s.queue.push({
    id,
    filename,
    mime,
    bytesBase64: buf.toString("base64"),
    ts: now()
  });

  res.json({ ok: true, id });
});

// --------- 4b) PC: yeni foto var mı? (poll) - BINARY ---------
app.get("/api/pullbin/:token", (req, res) => {
  const token = req.params.token;
  const s = sessions.get(token);
  if (!s || s.expiresAt <= now()) {
    return res.status(410).end();
  }

  if (!s.queue.length) {
    return res.status(204).end(); // no content
  }

  const item = s.queue.shift();
  const buf = Buffer.from(item.bytesBase64, "base64");

  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("X-Filename", item.filename || "phone.jpg");
  res.setHeader("X-Mime", item.mime || "image/jpeg");
  res.setHeader("Content-Length", String(buf.length));
  res.status(200).send(buf);
});

// --------- 4) PC: yeni foto var mı? (poll) - JSON (eski yöntem, kalsın) ---------
app.get("/api/pull/:token", (req, res) => {
  const token = req.params.token;
  const s = sessions.get(token);
  if (!s || s.expiresAt <= now()) {
    return res.status(410).json({ ok: false, error: "expired" });
  }

  if (!s.queue.length) {
    return res.status(204).end(); // no content
  }

  const item = s.queue.shift();

  res.json({
    ok: true,
    id: item.id,
    filename: item.filename,
    mime: item.mime,
    bytesBase64: item.bytesBase64
  });
});

app.get("/", (req, res) => res.send("OK"));

app.listen(PORT, () => {
  console.log("QR Upload Bridge listening on", PORT);
});
