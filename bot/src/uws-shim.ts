// diepcustom calls app.listen(port), which binds every interface. This shim binds HOST instead
// (default 127.0.0.1, so the game is only reachable through the reverse proxy).
// With TRUST_PROXY=1 the client address comes from the proxy's X-Real-IP header; otherwise every
// player would share 127.0.0.1, and a single ban (Client.ban bans by address) would lock everyone out.
import * as uws from "uWebSockets.js";

export * from "uWebSockets.js";

const HOST = process.env.HOST || "127.0.0.1";
const TRUST_PROXY = process.env.TRUST_PROXY === "1";

function withRealIp<T>(behavior: uws.WebSocketBehavior<T>): uws.WebSocketBehavior<T> {
    const { upgrade, open } = behavior;
    return {
        ...behavior,
        upgrade: upgrade && ((res, req, context) => {
            const ip = req.getHeader("x-real-ip");
            const resUpgrade = res.upgrade.bind(res) as (...args: any[]) => void;
            (res as any).upgrade = (userData: any, ...rest: any[]) => resUpgrade({ ...userData, realIp: ip }, ...rest);
            upgrade(res, req, context);
        }),
        open: open && ((ws) => {
            const ip = (ws.getUserData() as any).realIp;
            if (ip) (ws as any).getRemoteAddressAsText = () => Buffer.from(ip);
            open(ws);
        }),
    };
}

export function App(options: uws.AppOptions = {}) {
    const app = uws.App(options);
    const listen = app.listen.bind(app) as (...args: any[]) => uws.TemplatedApp;
    (app as any).listen = (...args: any[]) => (typeof args[0] === "number" ? listen(HOST, ...args) : listen(...args));
    if (TRUST_PROXY) {
        const ws = app.ws.bind(app) as (pattern: string, behavior: uws.WebSocketBehavior<any>) => uws.TemplatedApp;
        (app as any).ws = (pattern: string, behavior: uws.WebSocketBehavior<any>) => ws(pattern, withRealIp(behavior));
    }
    return app;
}
