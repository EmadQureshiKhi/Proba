/**
 * A small app of the kind Proba tests, with no dependencies: a game, and a shop with a wallet of its own.
 *   - It keeps the tester's one-time code from ?proba= in the address.
 *   - It tells Proba when the tester reaches level 3 or buys a minute from their balance in the app (proba.mjs).
 *   - With a Fiber node of its own it also sells for an invoice that carries the code, for payment steps.
 * Settings: PORT, PROBA_CONFIRM_URL, PROBA_APP_KEY, and FIBER_RPC_URL for a node (FIBER_CURRENCY, Fibt by default).
 */
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { confirmOnProba } from "./proba.mjs";

const PORT = Number(process.env.PORT ?? 42095);
const NODE = process.env.FIBER_RPC_URL;
const MINUTE_CKB = 2;

/** Players by session cookie. A real app keeps the code beside the user in its database. */
const players = new Map();
const newPlayer = () => ({ code: null, points: 0, balance: 5, minutes: 0, invoice: null, preimage: null, paid: false, said: [] });

function player(req, res) {
  const id = /(?:^|; )arcade=([0-9a-f]{32})/.exec(req.headers.cookie ?? "")?.[1];
  if (id && players.has(id)) return players.get(id);
  const fresh = randomBytes(16).toString("hex");
  res.setHeader("set-cookie", `arcade=${fresh}; HttpOnly; SameSite=Lax; Path=/`);
  players.set(fresh, newPlayer());
  return players.get(fresh);
}

async function tell(p, event, note) {
  if (!p.code) return;
  const answer = await confirmOnProba(p.code, event, note);
  p.said.unshift({ event, text: answer.message ?? answer.error?.message ?? "No answer" });
}

async function rpc(method, params) {
  const res = await fetch(NODE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [params] }) });
  const { result, error } = await res.json();
  if (error) throw new Error(error.message);
  return result;
}

const actions = {
  async play(p) {
    p.points++;
    if (p.points === 3) await tell(p, "level_3", `Reached level 3 with ${p.points} points`);
  },
  async buy(p) {
    if (p.balance < MINUTE_CKB) return;
    p.balance -= MINUTE_CKB;
    p.minutes++;
    await tell(p, "paid_minute", `Paid ${MINUTE_CKB} CKB from the arcade balance`);
  },
  async invoice(p) {
    p.preimage = `0x${randomBytes(32).toString("hex")}`;
    const made = await rpc("new_invoice", {
      amount: `0x${BigInt(MINUTE_CKB * 1e8).toString(16)}`,
      currency: process.env.FIBER_CURRENCY ?? "Fibt",
      // The tester's code in the description proves whose payment this is.
      description: `One minute${p.code ? `, ${p.code}` : ""}`,
      payment_preimage: p.preimage,
      expiry: "0xe10",
      allow_trampoline_routing: true,
    });
    p.invoice = { address: made.invoice_address, hash: made.invoice.data.payment_hash };
    p.paid = false;
  },
  async check(p) {
    if (!p.invoice || p.paid) return;
    const { status } = await rpc("get_invoice", { payment_hash: p.invoice.hash });
    if (status !== "Paid") return;
    p.paid = true;
    p.minutes++;
  },
};

const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const button = (action, text, off = false) => `<form method="post" action="/${action}"><button${off ? " disabled" : ""}>${text}</button></form>`;

function page(p) {
  const level = Math.min(3, p.points);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sample arcade</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f4f5f7;color:#16181d}main{max-width:640px;margin:0 auto;padding:32px 20px;display:grid;gap:16px}
h1{margin:0;font-size:28px}h2{margin:0;font-size:18px}section{background:#fff;border:1px solid #dfe2e8;border-radius:14px;padding:20px;display:grid;gap:12px}
p{margin:0}.row{display:flex;gap:10px;flex-wrap:wrap}button{font:inherit;font-weight:600;padding:10px 16px;border-radius:10px;border:1px solid #16181d;background:#16181d;color:#fff;cursor:pointer}
button:disabled{opacity:.4;cursor:default}code{font:14px/1.5 ui-monospace,monospace;overflow-wrap:anywhere;background:#f4f5f7;padding:2px 6px;border-radius:6px}ul{margin:0;padding-left:20px}
</style><main>
<h1>Sample arcade</h1>
<p>${p.code ? `Playing with the Proba code <code id="code">${esc(p.code)}</code>` : "Opened without a Proba code, so nothing is reported."}</p>
<section><h2>The game</h2><p id="level">Level ${level} of 3</p><div class="row">${button("play", "Score a point", p.points >= 3)}</div></section>
<section><h2>Play time</h2><p id="balance">Arcade balance: ${p.balance} CKB. Minutes bought: ${p.minutes}.</p>
<div class="row">${button("buy", `Buy a minute for ${MINUTE_CKB} CKB from my balance`, p.balance < MINUTE_CKB)}${NODE ? button("invoice", "Pay with my own Fiber wallet") : ""}</div>
${p.invoice ? `<p>Invoice for one minute</p><code id="invoice">${esc(p.invoice.address)}</code>${p.paid ? `<p>Paid. Your receipt's preimage:</p><code id="preimage">${esc(p.preimage)}</code>` : `<div class="row">${button("check", "I have paid")}</div>`}` : ""}</section>
<section><h2>What this app told Proba</h2>${p.said.length ? `<ul id="said">${p.said.map((s) => `<li><code>${esc(s.event)}</code> ${esc(s.text)}</li>`).join("")}</ul>` : "<p>Nothing yet.</p>"}</section>
</main></html>`;
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = player(req, res);
  try {
    if (req.method === "POST") {
      req.resume();
      await actions[url.pathname.slice(1)]?.(p);
      res.writeHead(303, { location: "/" }).end();
      return;
    }
    if (url.pathname !== "/") {
      res.writeHead(404).end();
      return;
    }
    // The newest code wins: each step on Proba opens the app with a code of its own.
    const code = url.searchParams.get("proba");
    if (code && /^[A-Za-z0-9]{4,12}$/.test(code)) p.code = code.toUpperCase();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(page(p));
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" }).end(String(err));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Sample arcade on http://localhost:${PORT}`));
