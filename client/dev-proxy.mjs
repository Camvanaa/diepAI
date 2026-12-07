// Local loopback-only dev proxy serving client/out/ and forwarding /api/* + WebSockets to a local diepcustom server.
// Usage: node client/dev-proxy.mjs [listenPort=18080] [backendPort=18091]
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, "out");
const root = path.resolve(here, "..");
const referenceFiles = new Map([
    ...["input.js", "dma.js", "loader.js"].map((name) => [`/${name}`, path.join(root, "diepcustom", "client", name)]),
    ["/wail.min.js", path.join(root, "deploy", "vendor", "wail.min.js")],
]);
const listenPort = parseInt(process.argv[2] || "18080", 10);
const backendPort = parseInt(process.argv[3] || "18091", 10);

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".woff2": "font/woff2",
    ".png": "image/png",
};

const server = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    if (urlPath === "/mix" || urlPath === "/static") {
        res.writeHead(302, { Location: `${urlPath}/${(req.url || "").slice(urlPath.length)}` });
        res.end();
        return;
    }
    if (urlPath.startsWith("/api/")) {
        const proxyReq = http.request(
            {
                hostname: "127.0.0.1",
                port: backendPort,
                path: req.url,
                method: req.method,
                headers: req.headers,
            },
            (proxyRes) => {
                res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
                proxyRes.pipe(res);
            }
        );
        proxyReq.on("error", (err) => {
            res.writeHead(502, { "Content-Type": "text/plain" });
            res.end(`Backend error: ${err.message}`);
        });
        req.pipe(proxyReq);
        return;
    }

    const rel = urlPath === "/" ? "index.html" : urlPath === "/mix/" ? "mix/index.html"
        : urlPath === "/static/" ? "mix/legacy.html"
        : path.normalize(urlPath).replace(/^(\.\.[/\\])+/, "").replace(/^\/+/, "");
    const reference = referenceFiles.get(urlPath);
    const filePath = reference ?? path.join(outDir, rel);
    if ((!reference && !filePath.startsWith(outDir + path.sep)) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Cache-Control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res);
});

server.on("upgrade", (req, clientSocket, head) => {
    const backendSocket = net.connect(backendPort, "127.0.0.1", () => {
        let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
            raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
        }
        raw += "\r\n";
        backendSocket.write(raw);
        if (head && head.length) backendSocket.write(head);
        backendSocket.pipe(clientSocket);
        clientSocket.pipe(backendSocket);
    });
    backendSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => backendSocket.destroy());
});

server.listen(listenPort, "127.0.0.1", () => {
    console.log(`Native client dev proxy: http://127.0.0.1:${listenPort} -> backend 127.0.0.1:${backendPort}`);
});
