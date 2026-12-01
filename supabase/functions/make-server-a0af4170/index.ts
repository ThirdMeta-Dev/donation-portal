import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { logger } from "npm:hono/logger";
import { createClient } from "npm:@supabase/supabase-js";
import { PDFDocument, rgb } from "npm:pdf-lib";
import fontkit from "npm:@pdf-lib/fontkit";
import * as kv from "./kv_store.ts";

const app = new Hono();
app.use("*", logger(console.log));
app.use("/*", cors({
  origin: (origin) => {
    const allowed = [
      "https://ujjwalbharat.org", "https://www.ujjwalbharat.org",
      "https://ujjwalawadekar.com", "https://www.ujjwalawadekar.com",
      "https://staging.ujjwalawadekar.com",
      "http://localhost:3000", "http://localhost:3001", "http://localhost:3002",
      "http://127.0.0.1:3000", "http://127.0.0.1:3001", "http://127.0.0.1:3002",
      "http://localhost:5173", "http://localhost:5174", "http://localhost:5175",
      "http://localhost:5176", "http://localhost:5177", "http://localhost:5178",
      "http://localhost:5179", "http://localhost:5180", "http://localhost:5181",
      "http://localhost:5182", "http://localhost:5183",
      "http://127.0.0.1:5173", "http://127.0.0.1:5174", "http://127.0.0.1:5175",
      "http://127.0.0.1:5176", "http://127.0.0.1:5177", "http://127.0.0.1:5178",
      "http://127.0.0.1:5179", "http://127.0.0.1:5180", "http://127.0.0.1:5181",
      "http://127.0.0.1:5182", "http://127.0.0.1:5183",
    ];
    return allowed.includes(origin) ? origin : null;
  },
  allowHeaders: ["Content-Type", "Authorization", "X-User-Token"],
  allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  maxAge: 600,
}));

const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

// ─── Helpers ──────────────────────────────────────────────────────────────────
function cachedJson(c: any, body: unknown, maxAgeSeconds = 120) {
  const res = c.json(body);
  res.headers.set("Cache-Control", `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds * 5}`);
  return res;
}

const ADMIN_EMAILS = new Set(["seo@hexanovate.com", "admin@ashakiran.org", "admin@shiksharaj.org"]); // v2
const isAdmin = (email: string | undefined) =>
  !!email && (ADMIN_EMAILS.has(email) || email.endsWith("@ashakiran.org") || email.endsWith("@shiksharaj.org"));
const receipt = () => {
  const now = new Date();
  const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;
  const num = Math.floor(100000 + Math.random() * 900000);
  return `SRUBF/${fy}/${String(num).padStart(6, "0")}`;
};
async function getNextReceiptNo(): Promise<string> {
  const now = new Date();
  const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;
  const key = `receipt_seq:${fy}`;
  const current = ((await kv.get(key)) as number | null) || 0;
  const next = current + 1;
  await kv.set(key, next);
  return `SRUBF/${fy}/${String(next).padStart(6, "0")}`;
}
async function getNextOfflineReceiptNo(): Promise<string> {
  const now = new Date();
  const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;
  const key = `receipt_seq_offline:${fy}`;
  const current = ((await kv.get(key)) as number | null) || 0;
  const next = current + 1;
  await kv.set(key, next);
  return `SRUBF-O/${fy}/${String(next).padStart(6, "0")}`;
}
const payId   = () => `pay_${crypto.randomUUID().replace(/-/g,"").slice(0,14).toUpperCase()}`;
const esc = (s: string) => String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");

// Extract the user JWT from X-User-Token (client sends user JWT here to bypass
// Supabase gateway JWT validation) or fall back to Authorization header.
function extractUserJWT(c: any): string | undefined {
  const xUserToken = c.req.header("X-User-Token");
  if (xUserToken) return `Bearer ${xUserToken}`;
  return c.req.header("Authorization");
}

// Local JWT decode — no network call, instant. Used as fallback when Supabase
// verify fails (e.g. network timeout). No expiry check — verifyUser() is the
// authoritative security check; this is only an identity fallback.
function getAuthUser(authHeader: string | undefined) {
  const token = authHeader?.split(" ")[1];
  if (!token) return null;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    if (!payload?.sub) return null;
    // NOTE: intentionally NOT checking exp here — verifyUser() handles security.
    // This fallback is only used when Supabase verify has a network issue.
    return {
      id: payload.sub as string,
      email: (payload.email || payload.user_metadata?.email || "") as string,
      user_metadata: (payload.user_metadata || {}) as Record<string, string>,
    };
  } catch { return null; }
}

// Server-side Supabase verify (used only for sensitive write operations)
async function verifyUser(authHeader: string | undefined) {
  const token = authHeader?.split(" ")[1];
  if (!token) return null;
  try {
    const { data: { user } } = await supabase.auth.getUser(token);
    return user || null;
  } catch { return null; }
}

// Fast local decode — only used for public/low-risk routes.
function resolveAuthUser(c: any) {
  return getAuthUser(extractUserJWT(c));
}

// Cryptographically verified auth — required for all admin and write operations.
async function verifyAdminUser(c: any) {
  const user = await verifyUser(extractUserJWT(c));
  if (!user) return null;
  return { id: user.id, email: user.email || "" };
}

// ─── Email via Resend ─────────────────────────────────────────────────────────
const NOTIFY_EMAILS = ["unmesh.wadekar@hexanovate.com", "kalpesh.wadekar@hexanovate.com"];
const SMTP_FROM     = "noreply@ujjwalawadekar.com";

// Keep edge-function work alive after the HTTP response has been sent
// (otherwise PDF generation + email can be cut off when the worker is recycled).
function bg(p: Promise<unknown>) {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) { try { rt.waitUntil(p.catch(() => {})); return; } catch { /* fall through */ } }
  p.catch(() => {});
}

// Fallback transport: SMTP (e.g. Gmail app password). Port 465 = implicit TLS;
// Supabase Edge Functions block outbound 25/587.
async function sendViaSmtp(
  subject: string, html: string, recipients: string[],
  attachments?: { filename: string; content: string }[],
) {
  const user = Deno.env.get("SMTP_USER");
  const pass = Deno.env.get("SMTP_PASS");
  if (!user || !pass) return { ok: false, reason: "smtp not configured" };
  try {
    const { SMTPClient } = await import("https://deno.land/x/denomailer@1.6.0/mod.ts");
    const client = new SMTPClient({
      connection: {
        hostname: Deno.env.get("SMTP_HOST") || "smtp.gmail.com",
        port: Number(Deno.env.get("SMTP_PORT") || "465"),
        tls: true,
        auth: { username: user, password: pass },
      },
    });
    await client.send({
      from: `SRUBF <${user}>`,
      to: recipients,
      replyTo: "team@srubf.com",
      subject,
      html,
      attachments: (attachments || []).map(a => ({
        filename: a.filename, content: a.content, encoding: "base64", contentType: "application/pdf",
      })),
    });
    await client.close();
    console.log(`[EMAIL] ✅ Sent via SMTP "${subject}" → ${recipients.join(", ")}`);
    return { ok: true, via: "smtp" };
  } catch (e) {
    console.log(`[EMAIL] ❌ SMTP FAILED "${subject}" | error=${String(e).slice(0, 400)}`);
    return { ok: false, reason: "smtp: " + String(e).slice(0, 300) };
  }
}

// Resend first; if it fails or isn't configured, fall back to SMTP.
async function sendEmail(
  subject: string,
  html: string,
  to: string | string[] = NOTIFY_EMAILS,
  attachments?: { filename: string; content: string }[],
): Promise<{ ok: boolean; via?: string; reason?: string; messageId?: string }> {
  const primary = await sendViaResend(subject, html, to, attachments);
  if (primary.ok) return { ...primary, via: "resend" };
  const recipients = Array.isArray(to) ? to : [to];
  const fallback = await sendViaSmtp(subject, html, recipients, attachments);
  if (fallback.ok) return fallback;
  return { ok: false, reason: `resend: ${primary.reason} | ${fallback.reason}` };
}

async function sendViaResend(
  subject: string,
  html: string,
  to: string | string[] = NOTIFY_EMAILS,
  attachments?: { filename: string; content: string }[],
): Promise<{ ok: boolean; reason?: string; messageId?: string }> {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) {
    console.log("[EMAIL] RESEND_API_KEY not set — skipping:", subject);
    return { ok: false, reason: "no api key" };
  }
  const recipients = Array.isArray(to) ? to : [to];
  const payload: Record<string, unknown> = { from: `SRUBF <${SMTP_FROM}>`, to: recipients, subject, html, reply_to: "team@srubf.com" };
  if (attachments?.length) payload.attachments = attachments;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      console.log(`[EMAIL] ❌ FAILED "${subject}" | status=${res.status} body=${JSON.stringify(data)}`);
      return { ok: false, reason: JSON.stringify(data) };
    }
    console.log(`[EMAIL] ✅ Sent "${subject}" → ${recipients.join(", ")} | id=${data.id}`);
    return { ok: true, messageId: data.id };
  } catch (e) {
    console.log(`[EMAIL] ❌ FAILED "${subject}" | error=${String(e).slice(0, 400)}`);
    return { ok: false, reason: String(e) };
  }
}

// ─── PDF Certificate Asset Constants (Figma exports, base64-encoded) ─────────
const _LOGO_B64 = "iVBORw0KGgoAAAANSUhEUgAAAIMAAABmCAYAAADoFCJXAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAOdEVYdFNvZnR3YXJlAEZpZ21hnrGWYwAAHFBJREFUeAHtXU9zE9m1P+d2G8thwGKXBAjtxcswLwvENnkpWvbU22I+gcUnwCxSmExNIVdqAtRbWHwCxCfAXqUqFVs9VS9vi1hkYOYt3AQmWSIgM5Zs9b0553a31N1q/bNsWRh+Vf4jdfftP/fc8+d3zr2NMKHY+vLsJdzDEijMgYAsKHAUquL83VdfwweCP6381DphoFr46p8vYAwQMIGo3Dp3A5uiCkiCYOA6SCyRIMwhoLO5cq4IHwAqt88uZdTUE+GZzuYXP7sAYwDChKGy8vM7gEYRQK3Djnk9X3Jr+vuilYX63hqgKACq5fwfXz2AY4LHy9ks/71WqtX4/+zMyTs0Tpej+0ilVhfuvSrCIWKihCEUhF43Xlk5VwGBOYnNXDf16T/Q01cVSHfSzcrWbesKSm+d/nVIyKtkFpe1WUyDApe0ZVGKPecwTMfECENLEKR6sHD/VWtUbN0+Rw8LSnSpFqBcN6dOlJrNZpV9iPy9l/lu7bS/oQe88698nkYdDAgWptMnz8wufLV96LZaCwN4DmkC+pF2fCtdO4BF9x4XDhYKkI5SUJq///1TOCAcuTBsrZxzEbGfTaQRASwAi133INOhPHRRwDoLlDDMMkDzCo20klLqKZ3jEkwilCKNgHanMGA1f/fvl7e+nCNHurnc9XhEh/Z7BAcAE44YiIJGMtigJHU01ujhlNsbIUe/Fk1pLv72/vbT0ESQAS1R52e1XZWwzurVNKecptotABjuwv2X+uHRqJulUUfNiMfU/uOwPRKqMmmZmj6eO4NVNIOFjdsH+k6x2mbh4/P551AA10moVOwae96cfz4tnAiv03eS9GPYnd+rXGXl7EO1t5eH1MHC140PYIeF6GAwQWaCOhoNyN990VL9f/7d2dyUKZ7QAyvl735/k6KMxxRd2Pk/vjxTWbHIbHjbtK1A2/TI4CiEthfhx3dz9UwmOw2mw52Xv/tyjrdvrpwvUKc8pM6kc5iuPl6pYv7eq1Xerkeht2eHzql2Whve69BhTbvGXgjPd0KY1m+6mJyYmWAB7aX9AGoUWZVPmEbpN4dgwo5cM/TCf//P91UKsUo8gisr53lEZ2mgO10PQHMDlFeCzKnH00ChKOKsaZo2DIj5P2yz/W3b4Ia8yn/Y/PQ7VvMiTSMX+1J5V/pF7zgNT42GYaOJtd/+4cVTX8iba1qDxdoibVY3bobR1WFgYoUhDLe0Rrj9C+IcSDWTHqNR1tV+5u+5LqnWMoefxEm4pM8Xm2RvK7dIkNhDlzSysPv5stOnl5SQVY5AmPBRSq6SQLnz919uJPfn7cQDrIGhHNYauEsaSah4B2J/Gidf1J37dfQe6M+1iCPMpvMaaS8HDhkTSTrxg85On9rOzpx6TZqBRklTP2QOOXupR/8BEg/B9nTHuExRyLK2+0xckTmgznJ5P6VwNnlsduaTh7S9xMQWCc9jJnzYxJDw2WnnyoC5RE+PtJXhC0DDvK4kq3jFnevS93l9zn0if+8fq8o0c3T+3DgEgTGRmiF40EE45ZMv/UgX0h5L1BGx0JRU7k3YgVqoWsmGv2AbTn38pqMBNkGh1uBORqidQNPuKnzK1zJKyhJ/DM6xQQJZ4hFNNPJ23UNrlNEWmK2xYSI1A8noI1LxQSfoWJsutE/4qWSBfruhILB2IY3yUGY6wzJTTbU9ewFaUNTUFO/HEcQ6O6wsHLtqr7szN2M+Yi2ACKUoXSzB0Nctm12IownGRAoD203cMXOkaufyd19dJkesSJ1UqPyeooVuQLRIK7RsewaNGxy/CxRLyV2FCW0nTGm1rkchRR15ilSusZ/iCwSWtm6dTeUn2NYrc8rmEJfzBxRp3GHthKBNg8uhsAA1lpzCQWHChEG1RhOr3cCZ0vbT5wOwWAkcyxYwYOeUcoWBS1tfnL/KPzrbyZC+ZomiIfes8H+pcC7tSmB6atUf+aIUOZcVvUatxpV5mQRV08S0rcx+BkUwvkZRvtA1mrvvhZaYHGEQrJ6JaLl9fi1ts1bjbNd1EsfXHtqU6NF7/ipvJ6bxDTmN66hJIszp7QYRWuEpMsa67mBFsbqhySNHIN7x/Y04fC9fsANqt7Yrr5y8Rr4O1ijksJ7xNdnLud8Gtl4JUwsiCdR6hxBPICZGGHyiBwtMw6Zt950p6XMOwYOlMWizxz5tmlXeTiGhpb14D65R58yRUKyxAP31izmtrnUH80imEew7huZ1InGWTwjDSb0mpnlZIylV0J9ZQ9E1KtHJdUQ1Weua77pfs4CwwA6TGzkqTFwKuxdCRnDQdO4gDGDfczKrKSi/Aco+7oU1ExpNpKNer2dZzac5hUkwiSSU0nzC7g+v38B+Yfh/UOcZjjcmmo5OQkcIOp2retpfn6jSSayazv6NoqIVFP2/YuLV/Kh4r4RBAa5T6GZLBRu9d1Q+7Ux6zzSNAoxyTolMbVv5+weTJv6IIwAnfCrL1ntH/BwlRnIgs5ad9X6CVyhYbz10Gr2uWVdPa65z7NXqccPQwsACIDPiBh1Y0KVoXaAAyruNnWJ9+//GUub9EaNjKGE4/alNQmAwNTyo+nUbjR2bBUIL0Yy4g0ode6/8fUSj0SgM7EBmLy6UabT3DekSsKanp8t14mTkjMmCsPyeURsfDKZPZEoDCcPpi/N3OgSBeHclvLJQ8JS89qoO4yjt7Em4ZICxSvsHSRphf3Ixf4Xc8tpHQZhcKErZ9+2d7EXbUmBsxw6kzJyoywfdnMRszs6qBh2jIEwireOMvC53xRpKtODDhN36z6+FqMLhwg7/oU5+QYNzu9uO1J/ubqNe7KsZpDDuoIwciLD89tlWz9lMtapTm724UG1dEKV5+Tv67zp8oKDnocL/KaG2/vbbrUN9FtHzSVAP3z7fWu13TF86Gr0oDSudt882+05rY20CUclUONaKnY/YH/r7DAIsCGVMYS0z9+sLvcJFXxDiWcD6bn0Njik4Smpm8BKlwhdbZhHZn5LVvR93nVFCaz8CY19NWEFZ3oG02w3D0dF0w9PTMzmY+7WddjGBIKy3nUdtj8rHkWsI+RalcJlyWdnWgGEo1qgG0LOCzMX51drzrSIMAX6ObJ6VhAIeYLv90BIGzSZm4Cqla2vvvqlsRC6gbft9tMJFSNwAa4SoIBC0YwIjIBx5wxzTbDTcntprxDZP/vK/LoEwNpDvtY8LTozsHYqmKjAgdNtAbUu40K9divIukC/Q4Xvw/SkYHmZ4AQoNR4CeWwCnP/u89PbZX27yNg9k0YDEFC4lYqTTqf/MX1WeKCfIqBbhBH2Q+Wz+Qv3ZVqqmUcp4okfeEDAyMzXzYn7xX88rXx9YmzQaqU2bEmWWAKOc/rD9UvwkM2sqvKYGiKqDAbWRGFBB9MG1mvF2KYFWOP3ZQjXqx+kwHsS+kmqCL2BKTG9EO5JuuBD+zw9UQbz+H7FdeMrHCynWk6wkCVGhnyCwEBKZ5U4rdMn73T75y3xstEoQS0OwnW2QfWUB5jb9h3MAbRIMFCUWhMTXLkdYWPfOvHm+Ncc/bNujO3gmPoGB0KlZEbz8m283g7Y3kc8VPYJkrMiagH9oEK/xfXcI04AQHsCVVEmMgMMSuqg5lN41FN7lQWwVPbh1ktobvfZhIYyc2zIFCVUEUk8uHQkWX8eBtaniBS7UEY9ICC7zyIxyLnRPxchuzru/bfYdqacu2ksdglDnZ+040f34XLHBSYIvZ4wlyBhVn+HdPwRJeiH5pRSyo1G6KLf2nbNe+8apJr/ni2NiI3YAXSQ5PyWWVkgBj9gUCbaiH1graSGk0SHBK3ScA2Gdt7V+EK51nIiug81QrE0axQO3Gfz48yni+9WebxbSiDfuMB7FvrbYzMMASPYDm9hupJ4AGRMufs771QaxdqLkhH4QynuQlMZBkf2lvagEVyPFHE5gfuLN80rsobAwdPoiUCWVeLlr+2zv0XgSDeFwx5sLH1oaW0pwqUPmBm6Tm6VOjHZESrv+qB0iTR8jnaQqv/2u7fhpxrZutCb2cASW5hh2ay8BNi3X6XorkfaKQ5NOxIxV9ysIDNYcPBK0XYvZTWEnNYTZmjHVhjR5hZYe7bMWUqq9D3WglzGutj5noKNzpBFT2altSuXFNKFWu9HPCq4m2xxGELL/YffM1Dbr8cgmOfJjbQW+QepGHswppmVQiFinybia3i9YTTaFtKNtsz1jwir8zJ0APEG1tQPUjB+8jX5ti4x8EGtXKrvVpk95O9E2937ccfq1aWRgo1ub+jMGk2t9uIP4AFEQNdAzjKWBEddc9fS8hQ4703wD8vHItC++ebZ5bZSiIhHwCBqIeGC1Bj/8rfI04UhBZjoTU32sDiMfspzmhj7QHR5xcFEoK7qd/IBytE3mRGCQNmVUMBMFt9HKaKWGTjBxFneY/dM6lE2VidNpkYLT2N3JxbihfYIy0BHvmm6a1RAcEHT8GxlxdK5YmNcxyknisxfni30bjoaGRJFHN7177jyKO4XCHqjNXoj4E2rIbGNKlMBD0O11TNThDdEREnMJAZljNssHxfAK4cm4RGXESOFJEkpFvXC0ott4REqpZ0+39ydmrVfnafsbdfaS0QBhz5BXk22yne0m6JrsiYz+jsRaRGBp9JyBAcHtDqQVvLiATSle8CsO9iMi96q1wSBJw2Egav+vQ0Un/EIh3oja9sPGu28rG0lSizuPCaNTv7JjjpwmkAwjEeLJ9WSb2kQlyRnSOipjPOE2o0Jx8ldMdCWm1yXbjJgQJXCgaq8u9HwqdB9EBQ7iA0Tvo30sz2ae5yC1QRQ6muBQpHUxbGczM+sHZS4wyh0kVHoIDnuSAkGwhGeUOYSavTi/zT8d7JpS6908Z03OJAQibJOE4nXYpumJapLsSbapULWFg55PP7OjORSivIeJ/WkAlNuf0k2b5noSPA+ztkmWdb8Q4Ulizh4xbWrGqIyqIZJ1DQq7O18sEKkkkAZaKZXYbmO33tOk6ajGkLmh2iSyJ7ln0rfxk0QLD7kTwkHDdv70Z/YNEt6K5k8SeRroA6GaHefoJ3Rcl0qsbdWn3gdPhnW9hvCfFJozR6lSJ6mqh0NcpSsDnV57s/PHqpCEppTegS04gybB2GQQU2ilsqQDtsm+TTIy4qkCWlNpLbOgOL+CyihBB+EWCFjUUQZld5wjOSAhbi6TmjpgcCN9I+xYbqfP+dLQkUvj4lfKhhXj30qHchjFtCxgGiJ1DdH4uicTmNoOMZpE8FyJZEldsqdfj0KM0bXZ5JmzWrX0Fyhr5BRuDNJm+rPpDvJTHkBDaoKKNQbE6hLVKtRlKRlG9jyHXiVX1niiEk/5g4TgMW0e3kfa+eqN+sNeAyg1sdrjglh6SQV6Vamw2sT2+oiGp7JCqFzAsdvJA2l0WMehyEXT6EqUoNus7KBqfLe+W4re7zD0+7BCFyA22FLPl5IWiAK7bRjGG+4JZsfQW/ZNwPGBfj4SclIIX/shkobxnjJ72I0F7OhkUuXEGp7p1j61fQclL2DSB/SMm6ph//Dd/z7teb4+2rmrMIRg0iQ+D2IoOE3ZWE5e5IcMfp6+9lSUIMNSP66AhYLLDART4ppfIcZVYTYoduGMsdNr2kL0fFKo5V5MZV9hiFyUTZK6JCTmewpGMCeA7NfqKLb9I8aPgYUhCu3ZZrTNtCQas6Qe/ZVReGbVjxSnf5yB/V5iX8JwEGAHR6AialnkepWAs5pDEDaMCTpZx9lb1KXpVcpfc1nb5Ag3XYsksm3QyG64pscMTsOaYjotHme4TSkXf/iuon2MU5/mr4pE2dpHQEdRz0FhrAt8aUGgNCykCwLDMg3hhOSJgWrgpNAHBXIk907gaFFeCsamGVJDVa6l8FWwHd+7HQ+f/mx+DZMv5NDedJTuDUvUQ6AVOUdQZp6Cjnai7TGxA3Pdy9ZHxYDXmIJBopD9YGwLfOnwKDrTiifwPvdvqFNQ/Gn8bBc9b7dsGKZLJM566E8k42ddnh4gWa8o6Tzvnm+lchxJli5tdvmpTz+/SmRauZU2p5t782xrKCa1y7n5Gi193jFMxB0EYzMT8erf+ARe5uWbIGM5EAphC2F1D3P+nCeBA4aKVDwzdczJsqQdfvftXzaU9Irtg+LV1scJR7MoaGJGFiPwjp3wMxq4yPMNI2rcOsgqLAYLpJ4Lgt612rdbXTOgEuNLGGeUHFkzTCLGZiaULuEOQLw+T7BJ2j2lvHVEww4O4HkXhfZW6RwGf8EV3f32EbwOVdS7qvcvfWuFzjyDWkO6nodOGClNIsYnDAqpo9vT9njix+yn8zbxCw4nvXgOIwgjBzL9eF6ACo4IRAXfjExS6Emq8bxT4Yki/ZuLzcwGA0zBvkLeOcp76YWxCQPbXnKaHIhGDoiL5A8sGuHnNEEIEl1HlfEM1rOKOr6lrvt+9vkaSrXcO0YTNvk/LkwgxuozYMbj6W/OEIe4nI07rIxnPx/EX+ownvXbre+kmhWuOhp1ruNRY6zCwBVDXMzJ5W0wgFAoqZzDyHgy+cVhZVilRObqcXIGuA5f0YhpAZ5Jlaah0lbD4+iE54nynEs971LP2YSJruc4koXEg5H+KJLwCuEGcwQt/sB5gm5rN+wXwfoMDkTXZyBzZdLPaRrdEmTZAG3z7ehxXCn07m+dfIXPa8QLUXTF0bfxjG2QwbVIcB4iDFCjcAQ40lXlA0fM4f+19w24hBhZEoeiDq4tnL64ELB0sqorlRVasE9INEn1p7+iIKhrLHR+r7oumZO2Gt6bZ91T9zyhlgQCJlEgjvwVAx2JK9VlR803CJuiEBtGgVKDcxW6hA2Kb7osdai1goyHv2+fVfrSxCwQZJ4KMGE40jfRsINGgsAxuw0jYCgyCnEwroJyJv1mLTHFHv1MWqIE7zGOTBjSHLQOIFQ5XxBM0HW67cYzpQad4yGJ2BpkPya9pmamc712QTRzkWutvfvmL/ua/CoQ9v/apAPEkQiDX7DSUf3r6BVSIhNOlKeqnC9gtcpRiPbKmT6Ovsneh8W5i0E0RNoaVf7J2CREZoUDM4+i3EvIYivkK9mXlewGSqa9hgnAkQhDcjIqO2jc2aHH3dqQMluZ6WMJ6nFKs1ZykY1uCNeoYmdPT65hAWt4c2+/2brOE3haOwZTDXs0ZbV2le1pA+8rxu5AcvVSlNHjeJySRMXUnbvZd6REl+r0NBXP4+jmgCYQLBbS4Q+Iabmqdgy7NS9CcR7l87VwKcTjjLFrBhRBIipAdCnh5HI3CruMtmhEwPWT6JWIECrs12ZHwcQYZzGT60akTm7tsWjI+4jxC0PsTTQqtpKrJ+KlXLLpudAPStXePnNuDru0Ti+kzXs0ou/EDk8dW7hD2ONcyuAwMH6foUelMRpiMbpf13Rv1HwgZns5jkZyvaQBEYSUTusL5afdo/swWxn9PMiSQS3scwGQw8TYhUHF1kRCi6edc17Az/i1CRwuBevWhlDNtpCQk6emxcNwVGpfIDq1HfHGfmeSx9atgPZqrOFnf53K+JJBPFV/IA0RWUuLr7HfAqrjwNiFIW2tA15jIJnx67kAeQbWYxrGX+2+FVomlwfkBTr287BTlxo8GV8GMFmux5T2IBoithAZBPUdB7DGwigYuzDodZwU9Ez16unjPeoXurRheT8xtZPHApfMEGKMNh4cSeEVXjynkM5bCBv6gJN1sdXuBjzuMHEkPMO755uPdJwvkg8DHF7PcJC1qcM2oG3XHePHpp5lpJfyy3i51gIdXCBjyL5tpsGrkyaILQsoOljJ5Kozeu2FAcBk2n6OOyyMfUZVGjjhE8T9+zuezMNh1Eemr3HApfmbE/HcDhpHmqgKMYog6OMPaaKvSH8hqwvHFBMhDJOKZIk8g1T5oZTgTQKOpbobFpVb526AXipZudLwygtf/bPlfHIUQjzATWK/ZzlvMcjq7O8rPihh2Pri/FX0KDml5PL8/e81V1FZsSxAj6e6haYmK5VaXbj3qggfGD4oM4GeXCTxt5HnZwTI33Nd2lIwTdPO3315hgL+ZYF4p/L7c0dOAo0bH5Rm0FoAPDt/72W5934/v0PceBF23p3Jl2ox5/TxcjY7O/PJJSU8N2pOjgMmRhi2bpEKFzh4+dqgUNLikU93agWfy9TRTs9jUFKKHEsd+3JbCpf5BfCaiJLETqJwYb+XJlRt/quXI2daDwoTIQyVopWFRpPs9iEIA/sCEqlT1VPqyFkQTD6Nch7KmaC5SinVNXI6bRgNtRPCzP3mq+2J0DATZya2bp+7goCOlOrBwv1XmnKurJx9SB1g5e++yCf3r6ycI5UuCvm7f5+Lt2NRO55DD9uKPuytlXMuv/YgbDsKbQKmT15AnkKHJiTPV7l97rWU8IiPDc67SOe9vLlyviAQHpLPgb3vLf2aJgWT50AqeEQjrprWWYOAO1Q3ozRVDbtydzn8fmvlbBkRL2TMqY53PFVun13Lzpx6jZQ0o062UxtXsiQE3tDCyavJyOSKMe83jnzeRBTByLkAsvN9C4zK7V8sUQcs8nrPnGtIOnB/WvmpNQ2mU7l16glkjOtkem6EU+JnM584JAiXyFQUk6OS/RX6s0wSVKRHwqQSh5sdpiR/7x+rdA2UIid/ApFL77qWwlVWzj9sVULpiUFMYMlDYUoPChMlDAh7i9R5bv7eKyexxaIHaQPPrxDKobT3ZeGZdmU5G1t3OQPmEnXSBdpnLV90+cG3tlOK+CGRRjc5xbx16+x6yDP45+WSNdbw9BflFVL9MZaxFV2wQwlejV8UHHARTtp9/Pl3Z3k9h0LbCCMJUHs5gknFZJkJxSxg3Dvn0d5y1IgDyN99lcdpM8cvFZOZT1JMCbr5P77qKHTN33/1YP7uK4tnPaEhnEpgThi1xr+o8yVHBiSMqkyjepsJqnaTRsH/y1Pv9GubSt1IKb5e00AuzHFJeK7r2wJZ8P0JqWsjGtBMy3kcOSbMZ2Ab3C52DdV+8LHVyXrUK6gKiNdMKuR9lbX5xc+6Vxplpm7qxbpmTurO5lHPvgLs/LCqSSdl5EnQqihh/a9fzPnt+OXzpBFYK/H7OJUdFaZY83jiCvslpjQX8/e+L+vDwS+WVTClq7dQHkrUNDImShgUTpXpd65y6/xj+lnLqKkn9GAV4UVUY2x9efaS1hYYf5nJ/F2XC01ekAkp9z2XFL79Vn7d5YmTZ2b5LzGSDkybekQ3mv4IZiFkQWGtBOYUC5FFwnQnbIuym7OtAhgpdUfvmvWa1mr+jcV8lBOiD89xRJgoYeDO1AQRkzoCcnpE7hiXaWRVyFZnecTzA8ZdfleVeqptu7+GYjbUBqhMfpPNnFb1FKZG29eRRmNPd+K0afoZSQPK/GfX2y2yadDmob63Ftsneo1/2H7KUQWbC/I99JoOlN18w9pGX8OM+UgLpDTdDE5t0wWthz4Q+S1aKHbV3iJMIN4LOnrry7lL0NzbUKS6xYxJNLFcgoZ4lC+5NSasVKNZRRCvOebn/QPa+Y524pSuP3B1Q/yWe80eku8R8St0lAL8MvjWS1559nWhFztIguaiwm2itvPJa9Dnlx6dS9WSzjCHsNrvSKG6jxrHOjfhC0VzCQR3MhITKd0TxlS5G+FTWbZ48ZCsn7zqjZBAIi1gk2P6NXzEh43K7fNq89a5EhwTfKx02ic0HQ38ymDjEhwTfBSG/SLIVkrlHRsT8W87wn/XhhJvrgAAAABJRU5ErkJggg==";
const _STAMP_B64 = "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";
const _ICON_LOC_B64   = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAAl0lEQVR4nGNkIAD4NZz/o4t9vLGXEZd6nBLYDCLGYCZyDcOlDsNAYg3DpZ6FGE0fru+BswU0XfCqRXEhNtchG4aNj64Paxji04xPnKCB5AD6GogrAvBFDIqB2BIqumZshiHrIyrZEEoqyADDy/jyKTaArh5rGBJrKNF5mRhDccnjjWVcmvBZRv+Eje4aQkFBdRcSDYgtJwHTkkBJNS0uyQAAAABJRU5ErkJggg==";
const _ICON_PHONE_B64 = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAAfUlEQVR4nGNkwAL4NZz/w9gfb+xlxKYGF0BRjGwQOiDWYCZSbCfJQHyuI0Yew0BqAdoZSGpsEjSQGEBMOKIY+PHGXkZKXUpQMzZX4bOUrEjB53WCBlKU9fABXK5Ct5DidMiv4fwf2TKiDaR64UBsXh9CeZkQIBSGMHmquxAA7ZktnnayFjYAAAAASUVORK5CYII=";
const _ICON_GLOBE_B64 = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAAlElEQVR4nLWUwRGAIAwEkfFvG/Zh3fZhG1agL5h4JJeImB8ktzkgQ0qDY/IKlnW7cO88dlNnJjRQBNxseI68fH4Ds1xJXcakJYrWVWDpEoUhtOhVhx4cIY3DXndaA9XhlzCt98Zwh7Nc4GWzO8WaxyuzV4uEhNPBthqwE1Rgr0uE08GOwlSHsgsTeR/I//9hBMzG6QbQW22cfp7p5wAAAABJRU5ErkJggg==";
const _ICON_EMAIL_B64 = "iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAAc0lEQVR4nO2R0Q2AIAxETxaQMWQOGJs9WIMN6odpUgnqGX6M4X029N2lAJPPsQCAiIgPaVhWS4YDAB8SasnDMh/S0XDdouhQA96I7M5J2KaxrSyu95A5wVVot6Fd0oC7GS1s2zCnoIRW+gQtZOl+yhT+jB3xtjbm4Pr3DQAAAABJRU5ErkJggg==";

// ─── Text-wrap helper for pdf-lib (no built-in wrapping) ─────────────────────
function _wrapText(text: string, maxW: number, font: any, size: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    const words = para.split(" ");
    let cur = "";
    for (const w of words) {
      const test = cur ? cur + " " + w : w;
      if (font.widthOfTextAtSize(test, size) > maxW && cur) { lines.push(cur); cur = w; }
      else cur = test;
    }
    if (cur) lines.push(cur);
  }
  return lines;
}

// ─── Font byte cache — warm once per Deno instance, reused across requests ──
let _fontCache: Uint8Array[] | null = null;

async function loadFontBytes(): Promise<Uint8Array[]> {
  if (_fontCache) return _fontCache;
  const urls = [
    "https://fonts.gstatic.com/s/lora/v37/0QI6MX1D_JOuGQbT0gvTJPa787zAvCJG.ttf",
    "https://fonts.gstatic.com/s/lora/v37/0QI6MX1D_JOuGQbT0gvTJPa787wsuyJG.ttf",
    "https://fonts.gstatic.com/s/dmsans/v17/rP2tp2ywxg089UriI5-g4vlH9VoD8CmcqZG40F9JadbnoEwAopxhTg.ttf",
    "https://fonts.gstatic.com/s/dmsans/v17/rP2tp2ywxg089UriI5-g4vlH9VoD8CmcqZG40F9JadbnoEwA_JxhTg.ttf",
    "https://fonts.gstatic.com/s/dmsans/v17/rP2tp2ywxg089UriI5-g4vlH9VoD8CmcqZG40F9JadbnoEwAfJthTg.ttf",
    "https://fonts.gstatic.com/s/dmsans/v17/rP2rp2ywxg089UriCZaSExd86J3t9jz86Mvy4qCRAL19DksVat-JDW3z.ttf",
  ];
  _fontCache = await Promise.all(
    urls.map(u => fetch(u).then(r => r.arrayBuffer()).then(b => new Uint8Array(b)))
  );
  return _fontCache;
}

// ─── PDF Certificate Generator (Figma-accurate: Lora + DM Sans, A4) ──────────
async function generateCertificatePDFBytes(d: any): Promise<Uint8Array> {
  const [loraSBb, loraMedb, dmRegb, dmLightb, dmSBb, dmItalicb] = await loadFontBytes();

  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  const [fLoraSB, fLoraMed, fDmReg, fDmLight, fDmSB, fDmItalic] = await Promise.all([
    pdfDoc.embedFont(loraSBb), pdfDoc.embedFont(loraMedb),
    pdfDoc.embedFont(dmRegb),  pdfDoc.embedFont(dmLightb),
    pdfDoc.embedFont(dmSBb),   pdfDoc.embedFont(dmItalicb),
  ]);

  const logoBytes      = Uint8Array.from(atob(_LOGO_B64),       c => c.charCodeAt(0));
  const stampBytes     = Uint8Array.from(atob(_STAMP_B64),     c => c.charCodeAt(0));
  const iconLocBytes   = Uint8Array.from(atob(_ICON_LOC_B64),   c => c.charCodeAt(0));
  const iconPhoneBytes = Uint8Array.from(atob(_ICON_PHONE_B64), c => c.charCodeAt(0));
  const iconGlobeBytes = Uint8Array.from(atob(_ICON_GLOBE_B64), c => c.charCodeAt(0));
  const iconEmailBytes = Uint8Array.from(atob(_ICON_EMAIL_B64), c => c.charCodeAt(0));
  const [logoImg, stampImg, iconLoc, iconPhone, iconGlobe, iconEmail] = await Promise.all([
    pdfDoc.embedPng(logoBytes), pdfDoc.embedPng(stampBytes),
    pdfDoc.embedPng(iconLocBytes), pdfDoc.embedPng(iconPhoneBytes),
    pdfDoc.embedPng(iconGlobeBytes), pdfDoc.embedPng(iconEmailBytes),
  ]);

  // A4: 595×842. LM=32 gives symmetric margins (left=32, right=595-563=32)
  const W = 595, H = 842, LM = 32, RE = 563; // RE = right edge of content
  const page = pdfDoc.addPage([W, H]);

  const rY  = (fy: number, fh: number) => H - fy - fh;
  const dt  = (text: string, x: number, fy: number, font: any, s: number, color: ReturnType<typeof rgb>) =>
    page.drawText(text, { x, y: H - fy - s * 0.82, size: s, font, color });
  const dtr = (text: string, rx: number, fy: number, font: any, s: number, color: ReturnType<typeof rgb>) =>
    page.drawText(text, { x: rx - font.widthOfTextAtSize(text, s), y: H - fy - s * 0.82, size: s, font, color });
  const ln  = (x0: number, x1: number, fy: number, thickness: number, color: ReturnType<typeof rgb>) =>
    page.drawLine({ start: { x: x0, y: H - fy }, end: { x: x1, y: H - fy }, thickness, color });

  const cGold    = rgb(0.749, 0.475, 0.114);
  const cOrgGold = rgb(0.718, 0.463, 0.028);
  const cBlue    = rgb(0.118, 0.333, 0.541);
  const cBlk     = rgb(0, 0, 0);
  const cGray    = rgb(0.553, 0.553, 0.553);
  const cFafa    = rgb(0.980, 0.980, 0.980);
  const cDivider = rgb(0.992, 0.925, 0.808);
  const cBorder  = rgb(0.863, 0.863, 0.863);
  const cRowLine = rgb(0.918, 0.918, 0.918);
  const cSecBg   = rgb(0.965, 0.965, 0.965);

  // ── 1. Header bars (shifted right by LM so they end flush at right edge) ────
  page.drawRectangle({ x: 126 + LM, y: rY(0, 7),  width: 437, height: 7,  color: cGold, borderRadius: 3 });
  const gSteps = 40, gW = 358 / gSteps;
  for (let i = 0; i < gSteps; i++) {
    const t = i / (gSteps - 1);
    page.drawRectangle({
      x: 205 + LM + i * gW, y: rY(0, 21), width: gW + 0.6, height: 21,
      color: rgb(0.071 + 0.019 * t, 0.209 + 0.042 * t, 0.341 + 0.063 * t),
    });
  }
  dtr("Donation Receipt", RE, 28, fDmLight, 8, cBlk);

  // ── 2. Logo ──────────────────────────────────────────────────────────────────
  page.drawImage(logoImg, { x: LM, y: rY(30, 102), width: 131, height: 102 });

  // ── 3. Address block ─────────────────────────────────────────────────────────
  const iSz = 10; // icon size in points
  const iGap = 4; // gap between text and icon
  dtr("Plot 89, Sr. No. 412, Neharu Nagar, Prasad Apt, Jalgaon, Maharashtra, 425001", RE - iSz - iGap, 55, fDmReg, 8, cBlk);
  page.drawImage(iconLoc,   { x: RE - iSz, y: rY(55, iSz), width: iSz, height: iSz });
  dtr("+91 9370318308  |  +91 7620688947",                                             RE - iSz - iGap, 69, fDmReg, 8, cBlk);
  page.drawImage(iconPhone, { x: RE - iSz, y: rY(69, iSz), width: iSz, height: iSz });
  dtr("www.ujjwalawadekar.com",                                                         RE - iSz - iGap, 83, fDmReg, 8, cBlk);
  page.drawImage(iconGlobe, { x: RE - iSz, y: rY(83, iSz), width: iSz, height: iSz });
  dtr("team@srubf.com",                                                                        RE - iSz - iGap, 97, fDmReg, 8, cBlk);
  page.drawImage(iconEmail, { x: RE - iSz, y: rY(97, iSz), width: iSz, height: iSz });

  // ── 4. Org name ──────────────────────────────────────────────────────────────
  dt("SHIKSHARAJ, UJJWAL BHARAT FOUNDATION",           LM, 142, fLoraSB, 10, cOrgGold);
  dt("Reg. No. (CIN) : U85499MR2026NPL474075   |   PAN : ABSCS9855K", LM, 158, fDmReg, 8, cOrgGold);

  // ── 5. Divider ───────────────────────────────────────────────────────────────
  ln(LM, RE, 169, 1, cDivider);

  // ── 6. Receipt No. / Date ────────────────────────────────────────────────────
  const receiptNo = d.receiptNo || "—";
  const dateStr   = _formatDate(d.createdAt || new Date().toISOString());
  const rnoLabel  = "Receipt No.: ";
  dt(rnoLabel, LM, 189, fLoraSB, 10, cBlk);
  dt(receiptNo, LM + fLoraSB.widthOfTextAtSize(rnoLabel, 10), 189, fDmReg, 10, cBlk);
  const dateLabel = "Date : ";
  dt(dateLabel, LM + 229, 189, fLoraSB, 10, cBlk);
  dt(dateStr,   LM + 229 + fLoraSB.widthOfTextAtSize(dateLabel, 10), 189, fDmReg, 10, cBlk);

  // ── 7. Body paragraphs ───────────────────────────────────────────────────────
  const BODY_W = RE - LM, LH = 14.4;
  const donorName = d.userName || "Donor";

  const p1 = [`Dear ${donorName}`, ..._wrapText(
    "With heartfelt gratitude, we acknowledge your contribution to ShikshaRaj, Ujjwal Bharat Foundation. Your support helps bring meaningful education, dignity, and opportunity closer to children who need it most.",
    BODY_W, fDmReg, 9,
  )];
  p1.forEach((line, i) => dt(line, LM, 219 + i * LH, fDmReg, 9, cBlk));

  // Mixed-font word-wrapping renderer (handles bold spans inline)
  const drawMixed = (
    segs: { t: string; f: any }[],
    startX: number, startFy: number, sz: number, maxW: number
  ): number => {
    const toks: { t: string; f: any }[] = [];
    for (const seg of segs) {
      const words = seg.t.split(" ");
      for (let i = 0; i < words.length; i++) {
        toks.push({ t: i === 0 ? words[i] : " " + words[i], f: seg.f });
      }
    }
    const lines: { t: string; f: any }[][] = [];
    let cur: { t: string; f: any }[] = [];
    let curW = 0;
    for (const tok of toks) {
      const tw = tok.f.widthOfTextAtSize(tok.t, sz);
      if (curW + tw > maxW && cur.length > 0) {
        lines.push(cur);
        const s = tok.t.trimStart();
        cur = s ? [{ t: s, f: tok.f }] : [];
        curW = s ? tok.f.widthOfTextAtSize(s, sz) : 0;
      } else if (cur.length > 0 && cur[cur.length - 1].f === tok.f) {
        cur[cur.length - 1].t += tok.t; curW += tw;
      } else {
        cur.push({ t: tok.t, f: tok.f }); curW += tw;
      }
    }
    if (cur.length > 0) lines.push(cur);
    for (let li = 0; li < lines.length; li++) {
      let cx = startX;
      for (const s of lines[li]) {
        if (s.t) page.drawText(s.t, { x: cx, y: H - (startFy + li * LH) - sz * 0.82, size: sz, font: s.f, color: cBlk });
        cx += s.f.widthOfTextAtSize(s.t, sz);
      }
    }
    return lines.length;
  };

  // Bullet line 1 — with bold spans
  const b1Lines = drawMixed([
    { t: "• Donations to ShikshaRaj, Ujjwal Bharat Foundation are ", f: fDmReg },
    { t: "eligible for deduction",                                         f: fDmSB  },
    { t: " under ",                                                         f: fDmReg },
    { t: "133(1)(b)",                                                       f: fDmSB  },
    { t: " of the Income Tax Act, 2025.",                                   f: fDmReg },
  ], LM, 267, 9, BODY_W);

  // Bullet line 2 — with bold URN
  drawMixed([
    { t: "• URN of registration under 354(4) section – ", f: fDmReg },
    { t: "ABSCS9855KF20261",                                         f: fDmSB  },
  ], LM, 267 + b1Lines * LH, 9, BODY_W);

  // ── 8. Donor Details Box ─────────────────────────────────────────────────────
  const BW = RE - LM; // box width = 531
  page.drawRectangle({ x: LM, y: rY(315, 247), width: BW, height: 247, color: rgb(1,1,1), borderColor: cBorder, borderWidth: 1 });
  page.drawRectangle({ x: LM, y: rY(315, 27),  width: BW, height: 27,  color: cFafa });
  dt("Donor Details", LM + 12, 321, fLoraSB, 10, cBlue);

  const row = (label: string, value: string, rowBottom: number, vFont = fDmReg) => {
    const labelFy = rowBottom - 25 + 5.83;
    ln(LM, RE, rowBottom, 0.5, cRowLine);
    dt(label, LM + 12, labelFy, fLoraSB, 10, cBlk);
    if (value) dt(value, LM + 12 + fLoraSB.widthOfTextAtSize(label, 10) + 6, labelFy, vFont, 9, cBlk);
  };

  row("Name :",    donorName, 367);
  row("PAN No. :", d.pan || "", 392);
  row("Address :", (d.address || "").split("\n")[0] || "", 417);

  // Mobile + Email two-column row
  const mobFy = 442 - 25 + 5.83;
  ln(LM, RE, 442, 0.5, cRowLine);
  dt("Mobile No. :", LM + 12, mobFy, fLoraSB, 10, cBlk);
  dt(d.phone || "", LM + 12 + fLoraSB.widthOfTextAtSize("Mobile No. :", 10) + 6, mobFy, fDmReg, 9, cBlk);
  dt("Email ID :",   LM + 277.5, mobFy, fLoraMed, 10, cBlk);
  dt(d.userEmail || "", LM + 277.5 + fLoraMed.widthOfTextAtSize("Email ID :", 10) + 6, mobFy, fDmReg, 9, cBlk);

  // Payment Details header
  page.drawRectangle({ x: LM, y: rY(442, 27), width: BW, height: 27, color: cFafa });
  dt("Payment Details:", LM + 12, 448, fLoraSB, 10, cBlue);

  row("Amount In Words :",    _amountInWords(d.amount || 0), 494);
  row("For the purpose of :", d.causeName || "General Fund", 519);

  // Bank row
  const bankFy = 519 + 5.83;
  ln(LM, RE, 562, 0.5, cRowLine);
  dt("Received in Our Bank Account :", LM + 12, bankFy, fLoraSB, 10, cBlk);
  dt("HDFC BANK A/C No. 50200120533381", LM + 200, bankFy,      fDmLight, 10, cBlk);
  dt("IFSC CODE: HDFC0000180",           LM + 394, bankFy,      fDmLight, 10, cBlk);
  dt("SHIKSHARAJ, UJJWAL BHARAT FOUNDATION", LM + 200, bankFy + 17, fDmLight, 10, cBlk);

  // ── 9. Watermark ─────────────────────────────────────────────────────────────
  page.drawImage(logoImg, { x: LM + 173, y: rY(335, 144), width: 184, height: 144, opacity: 0.06 });

  // ── 10. Second box ───────────────────────────────────────────────────────────
  const cCream = rgb(0.976, 0.949, 0.910);
  page.drawRectangle({ x: LM, y: rY(562, 68), width: BW, height: 68, color: cCream, borderColor: cBorder, borderWidth: 1 });
  // Amount In Numbers white box (right side)
  const amtBoxX = LM + 266, amtBoxW = RE - LM - 266 - 8, amtBoxH = 22;
  page.drawRectangle({ x: amtBoxX, y: rY(573, amtBoxH), width: amtBoxW, height: amtBoxH, color: rgb(1,1,1), borderColor: cBorder, borderWidth: 0.5 });
  dt("Amount In Numbers :", amtBoxX + 8, 577, fDmLight, 8, cGray);
  dt(`₹${_formatAmount(d.amount || 0)}`, amtBoxX + 8 + fDmLight.widthOfTextAtSize("Amount In Numbers : ", 8), 577, fDmReg, 8, cBlk);
  ln(LM, RE, 581, 0.5, cRowLine);
  dt("Date :", LM + 12, 574, fLoraSB, 10, cBlk);
  dt(dateStr, LM + 12 + fLoraSB.widthOfTextAtSize("Date :", 10) + 6, 574, fDmReg, 9, cBlk);

  ln(LM, RE, 601, 0.5, cRowLine);
  dt("Transaction Type :", LM + 12, 593, fLoraSB, 10, cBlk);
  const txType = d.paymentMethod || ((d.paymentId || "").startsWith("pay_") ? "Online / UPI" : "Offline / Cash");
  dt(txType, LM + 12 + fLoraSB.widthOfTextAtSize("Transaction Type :", 10) + 6, 593, fDmReg, 9, cBlk);

  dt("Ref. No. :", LM + 12, 612, fLoraSB, 10, cBlk);
  dt(d.paymentId || d.razorpayOrderId || "—", LM + 12 + fLoraSB.widthOfTextAtSize("Ref. No. :", 10) + 6, 612, fDmReg, 9, cBlk);

  // ── 11. Footer text ──────────────────────────────────────────────────────────
  dt(`Received with sincere thanks from Shri/Smt./M/S ${donorName}.`, LM, 667, fDmReg, 9, cBlk);
  dt("Your contribution strengthens better learning opportunities for children through ShikshaRaj, Ujjwal Bharat Foundation.", LM, 681, fDmReg, 9, cBlk);

  // ── 12. Terms ────────────────────────────────────────────────────────────────
  dt("Terms and conditions", LM, 747, fDmItalic, 7, cBlk);
  const terms = [
    "1.   This Receipt is not Transferable or Changeable.",
    "2.   If you have not provided PAN No., you cannot be eligible for tax deduction benefit under",
    "      section 133(1)(b) of Income Tax Act, 2025.",
    "3.   This is a computer-generated receipt. Valid without physical signature as per IT Act 2000.",
    "4.   For queries, contact: team@srubf.com | +91-7620688947, +91-9370318308",
  ];
  terms.forEach((t, i) => dt(t, LM, 759 + i * 10.64, fDmItalic, 7, cGray));

  // ── 13. Stamp (60×60, right-aligned to RE) ──────────────────────────────────
  // stamp image is 360x211 px, ratio ≈ 1.706. Draw at 100x59 pt.
  page.drawImage(stampImg, { x: RE - 106, y: rY(715, 62), width: 106, height: 62 });

  // ── 14. "Received by" / "Authorised Signatory" ───────────────────────────────
  dtr("Received by",                                    RE, 784, fLoraSB,  10, cBlk);
  dtr("Kalpesh Wadekar, Director",                     RE, 797, fDmReg,     8, cBlk);
  dtr("For, ShikshaRaj, Ujjwal Bharat Foundation.",    RE, 809, fDmLight,   8, cBlk);

  return await pdfDoc.save();
}

// helper: Uint8Array → base64 string (safe for large files)
function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

// ─── Formal Invoice HTML Generator (server-side, mirrors FormalDonationReceipt) ─
const _ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
  "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
  "Seventeen", "Eighteen", "Nineteen"];
const _tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

function _numToWords(n: number): string {
  if (n === 0) return "Zero";
  if (n < 0) return "Minus " + _numToWords(-n);
  let words = "";
  if (Math.floor(n / 10000000) > 0) { words += _numToWords(Math.floor(n / 10000000)) + " Crore "; n %= 10000000; }
  if (Math.floor(n / 100000) > 0)   { words += _numToWords(Math.floor(n / 100000)) + " Lakh "; n %= 100000; }
  if (Math.floor(n / 1000) > 0)     { words += _numToWords(Math.floor(n / 1000)) + " Thousand "; n %= 1000; }
  if (Math.floor(n / 100) > 0)      { words += _ones[Math.floor(n / 100)] + " Hundred "; n %= 100; }
  if (n > 0) {
    if (n < 20) words += _ones[n] + " ";
    else words += _tens[Math.floor(n / 10)] + (n % 10 > 0 ? " " + _ones[n % 10] : "") + " ";
  }
  return words.trim();
}

function _amountInWords(amount: number): string {
  const rupees = Math.floor(amount);
  const paise = Math.round((amount - rupees) * 100);
  let result = "Rupees " + _numToWords(rupees);
  if (paise > 0) result += " and " + _numToWords(paise) + " Paise";
  return result + " Only";
}

function _formatAmount(amount: number): string {
  const str = amount.toFixed(2);
  const [intPart, decPart] = str.split(".");
  const lastThree = intPart.slice(-3);
  const rest = intPart.slice(0, -3);
  const formatted = rest ? rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",") + "," + lastThree : lastThree;
  return formatted + "." + decPart;
}

function _formatDate(iso: string): string {
  const d = new Date(iso);
  // Format in IST (Asia/Kolkata) so certificate date matches the donor's local date
  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric"
  }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || "";
  return `${get("day")}-${get("month")}-${get("year")}`;
}

function generateFormalReceiptHTML(d: any): string {
  const fyStart = new Date(d.createdAt).getMonth() >= 3
    ? new Date(d.createdAt).getFullYear()
    : new Date(d.createdAt).getFullYear() - 1;
  const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;
  const dateStr = _formatDate(d.createdAt);
  const txnType = (d.paymentId || "").startsWith("pay_") ? "ONLINE / UPI" : "RTGS / NEFT";
  const amtWords = _amountInWords(d.amount || 0);
  const amtFmt = `&#8377; ${_formatAmount(d.amount || 0)}`;
  const receiptDisplay = d.receiptNo || receipt();

  const tableRow = (label: string, value: string) =>
    `<tr style="border-bottom:1px solid #aaa">
      <td style="padding:6px 8px;font-weight:700;width:180px;vertical-align:top;font-size:12px;font-family:'Times New Roman',Times,serif;color:#222">${label}</td>
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',Times,serif;vertical-align:top;color:#111">${value}</td>
    </tr>`;

  const cert80G = d.certificate80G ? `
    <div style="border:2px solid #4338CA;border-radius:4px;margin-top:16px;overflow:hidden">
      <div style="background:#4338CA;padding:10px 16px;text-align:center">
        <span style="color:#fff;font-weight:800;font-size:13px;letter-spacing:1px;font-family:Arial,sans-serif">
          &#128220; INCOME TAX DEDUCTION CERTIFICATE
        </span>
      </div>
      <div style="padding:14px 16px;background:#f0fdfa">
        <table style="width:100%;border-collapse:collapse;font-size:12px;font-family:'Times New Roman',Times,serif">
          ${[
            ["Certificate No.", `ITDC-${d.receiptNo}`],
            ["Donor Name", d.userName],
            ["PAN Number", d.pan || "To be updated — Please provide PAN for 80G benefit"],
            ["Donation Amount", `&#8377; ${_formatAmount(d.amount || 0)}`],
            ["Financial Year", fy],
            ["Section", "Section 133(1)(b), Income Tax Act 2025"],
            ["Nature of Donation", "General / Corpus Donation"],
            ["PAN", "ABSCS9855K"],
            ["Organisation Reg. No.", "U85499MR2026NPL474075"],
          ].map(([l, v]) => `<tr style="border-bottom:1px solid #99f6e4"><td style="padding:5px 8px;color:#115e59;font-weight:700;width:180px;font-family:'Times New Roman',serif">${l}</td><td style="padding:5px 8px;font-weight:700;color:#0f172a;font-family:'Times New Roman',serif">${v}</td></tr>`).join("")}
        </table>
        <p style="text-align:center;color:#0D9488;font-size:11px;margin-top:10px;font-weight:600;font-family:Arial,sans-serif">
          This donation qualifies for deduction under Section 133(1)(b) of the Income Tax Act, 2025.<br>
          Please retain this certificate for Income Tax Return (ITR) filing.
        </p>
      </div>
    </div>` : "";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Donation Receipt - ${receiptDisplay}</title></head>
<body style="margin:0;padding:20px;background:#f1f5f9;font-family:Arial,sans-serif">
<div style="max-width:680px;margin:0 auto;background:#fff;border:2px solid #333;border-radius:4px;padding:28px 32px;font-family:'Times New Roman',Times,serif;color:#000">

  <!-- Header -->
  <div style="text-align:center;border-bottom:2px solid #333;padding-bottom:12px;margin-bottom:10px">
    <img src="https://raw.githubusercontent.com/ThirdMeta-Dev/donation-portal/main/public/favicon.png" alt="Ujjwal Bharat" style="height:56px;width:auto;margin-bottom:8px;display:block;margin-left:auto;margin-right:auto" />
    <div style="font-size:11px;font-weight:700;letter-spacing:3px;margin-bottom:4px;font-family:Arial,sans-serif">DONATION RECEIPT</div>
    <div style="font-size:22px;font-weight:900;letter-spacing:0.5px;line-height:1.2;font-family:Arial,sans-serif">UJJWAL BHARAT</div>
    <div style="font-size:11px;margin-top:5px;line-height:1.8;font-family:'Times New Roman',serif">
      Plot 89, Sr. No. 412, Neharu Nagar, Prasad Apt, Jalgaon, Maharashtra, 425001<br>
      Mob.: +91 9370318308 &nbsp;|&nbsp; +91 7620688947 &nbsp;&nbsp; Email: contact@shiksharaj.org<br>
      Website: https://www.ujjwalawadekar.com/<br>
      Reg. No. U85499MR2026NPL474075 &nbsp;&nbsp; PAN: ABSCS9855K
    </div>
    ${d.certificate80G ? `<div style="font-size:11px;font-weight:700;margin-top:6px;line-height:1.6;font-family:Arial,sans-serif">
      Donations to Ujjwal Bharat are eligible for deduction under Section 133(1)(b) of the Income Tax Act, 2025:<br>
      <span style="font-size:12px">Reg. No.: U85499MR2026NPL474075 &nbsp;|&nbsp; PAN: ABSCS9855K</span>
    </div>` : ""}
  </div>

  <!-- Fields -->
  <table style="width:100%;border-collapse:collapse">
    <tr style="border-bottom:1px solid #aaa">
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif;width:60%">
        <strong>Receipt No:</strong> <strong style="font-size:13px">${receiptDisplay}</strong>
      </td>
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif;text-align:right">
        <strong>Date:</strong> <strong>${dateStr}</strong>
      </td>
    </tr>
    <tr style="border-bottom:1px solid #aaa">
      <td colspan="2" style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif">
        <strong>Received with thanks from Shri/Smt./M/S:</strong>
        <strong style="font-size:14px;text-transform:uppercase;margin-left:6px">${esc(d.userName || "Anonymous")}</strong>
      </td>
    </tr>
    ${tableRow("Address", esc(d.address || (d.donorType === "foreign" ? "International Donor" : "India")))}
    <tr style="border-bottom:1px solid #aaa">
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif;width:50%">
        <strong>Mobile No.</strong> &nbsp;&nbsp; ${esc(d.phone || "—")} &nbsp;&nbsp;
      </td>
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif">
        <strong>Email ID:</strong> <span style="text-decoration:underline">${esc(d.userEmail || "—")}</span>
      </td>
    </tr>
    ${tableRow("PAN No.", esc(d.pan || "— (Not Provided)"))}
    ${tableRow("Amount In Words", `<strong>${esc(amtWords)}</strong>`)}
    <tr style="border-bottom:1px solid #aaa">
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif;width:55%;vertical-align:top">
        <strong>For the purpose of</strong>&nbsp;&nbsp;<strong style="text-transform:uppercase">${esc(d.causeName || "General Fund")}</strong>
      </td>
      <td style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif;vertical-align:top">
        <strong>Received in Our Bank Account:</strong><br>
        <span style="font-size:11px">ICICI BANK &nbsp; A/C No. 123400027554220</span>
      </td>
    </tr>
    <tr style="border-bottom:1px solid #aaa">
      <td colspan="2" style="padding:6px 8px;font-size:12px;font-family:'Times New Roman',serif">
        <strong>Transaction Type</strong> &nbsp;
        <span style="border-bottom:1px solid #333">${txnType}</span>
        &nbsp;&nbsp;&nbsp;&nbsp;
        <strong>Ref. No.:</strong>
        <span style="border-bottom:1px solid #333;font-size:11px">${d.paymentId || "—"}</span>
        &nbsp;&nbsp;&nbsp;&nbsp;
        <strong>Date:</strong> ${dateStr}
      </td>
    </tr>
  </table>

  <!-- Amount Box -->
  <div style="margin:12px 0;border:2px solid #333;display:inline-block;padding:6px 18px;border-radius:3px">
    <span style="font-size:22px;font-weight:900">${amtFmt}</span>
  </div>

  <!-- Footer -->
  <table style="width:100%;border-collapse:collapse;border-top:1px solid #999;margin-top:0">
    <tr>
      <td style="padding:5px 8px;font-size:10px;color:#555;font-family:'Times New Roman',serif">Subject to realisation of Cheque / Online Transfer</td>
      <td style="padding:5px 8px;text-align:center;font-size:11px;font-family:'Times New Roman',serif"><strong>***Thank You***</strong></td>
      <td style="padding:5px 8px;text-align:right;font-weight:700;font-size:11px;font-family:'Times New Roman',serif">
        Received by
        <div style="margin-top:28px;border-top:1px solid #333;padding-top:2px;font-size:10px;font-weight:400">Authorised Signatory</div>
      </td>
    </tr>
  </table>

  ${cert80G}

  <!-- Terms -->
  <div style="margin-top:12px;border-top:2px solid #333;padding-top:8px">
    <div style="font-weight:800;font-size:11px;margin-bottom:4px;font-family:Arial,sans-serif">* TERMS &amp; CONDITIONS</div>
    <div style="font-size:10px;line-height:1.7;color:#333;font-family:'Times New Roman',serif">
      1) This Receipt is not Transferable or Changeable.<br>
      2) If you have not provided your PAN, you cannot claim deduction under Section 133(1)(b) of the Income Tax Act, 2025.<br>
      3) This is a computer-generated receipt. Valid without physical signature as per IT Act 2000.<br>
      4) For queries, contact: contact@shiksharaj.org | +91 9370318308
    </div>
  </div>

</div>
</body></html>`;
}

// ─── Normal Payment Confirmation Email (for non-80G causes) ──────────────────
function generateNormalReceiptHTML(d: any): string {
  const dateStr = _formatDate(d.createdAt || new Date().toISOString());
  const amtFmt = `&#8377;${_formatAmount(d.amount || 0)}`;
  const txnType = (d.paymentId || "").startsWith("pay_") ? "Online / UPI" : "RTGS / NEFT";

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Payment Confirmation - ${d.receiptNo}</title></head>
<body style="margin:0;padding:20px;background:#f1f5f9;font-family:Arial,sans-serif">
<div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,.08)">
  <div style="background:linear-gradient(135deg,#4338CA,#3730A3);padding:28px 32px;text-align:center">
    <img src="https://raw.githubusercontent.com/ThirdMeta-Dev/donation-portal/main/public/favicon.png" alt="Ujjwal Bharat" style="height:48px;width:auto;margin-bottom:10px;display:block;margin-left:auto;margin-right:auto;filter:brightness(0) invert(1)" />
    <div style="font-size:11px;letter-spacing:3px;color:rgba(255,255,255,.7);margin-bottom:6px">PAYMENT CONFIRMATION</div>
    <div style="font-size:20px;font-weight:900;color:#fff">UJJWAL BHARAT</div>
    <div style="font-size:12px;color:rgba(255,255,255,.7);margin-top:4px">https://www.ujjwalawadekar.com/</div>
    <div style="margin-top:16px;background:rgba(255,255,255,.15);border-radius:8px;padding:12px">
      <div style="font-size:32px;font-weight:900;color:#fff">${amtFmt}</div>
      <div style="font-size:13px;color:rgba(255,255,255,.8);margin-top:2px">Successfully Received</div>
    </div>
  </div>
  <div style="padding:24px 32px">
    <table style="width:100%;border-collapse:collapse;margin-bottom:20px">
      ${[
        ["Receipt No.", esc(d.receiptNo || "—")],
        ["Donor Name", esc(d.userName || "Anonymous")],
        ["Email", esc(d.userEmail || "—")],
        ["Phone", esc(d.phone || "—")],
        ["Cause", esc(d.causeName || "General Fund")],
        ["Payment Method", txnType],
        ["Transaction ID", d.paymentId || "—"],
        ["Date", dateStr],
        ["Donation Type", (d.frequency || "one-time").replace("-", " ").toUpperCase()],
      ].map(([l, v]) =>
        `<tr style="border-bottom:1px solid #f1f5f9">
          <td style="padding:9px 12px;font-size:13px;color:#64748b;font-weight:600;width:45%;vertical-align:top">${l}</td>
          <td style="padding:9px 12px;font-size:13px;color:#0f172a;font-weight:500">${v}</td>
        </tr>`
      ).join("")}
    </table>
    <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:10px;padding:16px;margin-bottom:20px">
      <div style="font-size:14px;font-weight:700;color:#15803d;margin-bottom:6px">&#10003; Payment Successful</div>
      <div style="font-size:12px;color:#166534;line-height:1.7">
        Thank you for standing with this mission. Your contribution helps us carry practical, teacher-led learning to children who deserve better opportunities, stronger confidence, and a more meaningful education.<br><br>
        <em>Note: This cause does not currently issue Income Tax Deduction Certificates.
        For eligible causes, please visit our website.</em>
      </div>
    </div>
    ${d.impactDescription ? `<div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:10px;padding:14px;margin-bottom:20px">
      <div style="font-size:12px;font-weight:700;color:#c2410c;margin-bottom:4px">Your Impact</div>
      <div style="font-size:12px;color:#9a3412">Your donation will help bring real learning, support, and opportunity closer to a child, a classroom, or a school.</div>
    </div>` : ""}
    <div style="border-top:1px solid #e2e8f0;padding-top:16px;text-align:center">
      <div style="font-size:11px;color:#94a3b8;line-height:1.8">
        Ujjwal Bharat &middot; Plot 89, Sr. No. 412, Neharu Nagar, Prasad Apt, Jalgaon, Maharashtra, 425001<br>
        Reg. No. U85499MR2026NPL474075 &middot; PAN: ABSCS9855K<br>
        <a href="https://www.ujjwalawadekar.com/" style="color:#94a3b8">ujjwalawadekar.com</a> &middot; contact@shiksharaj.org<br>
        This is a computer-generated receipt. Valid without physical signature.
      </div>
    </div>
  </div>
</div>
</body></html>`;
}

// ─── Thank-you confirmation email (email body for all donations) ──────────────
function generateThankYouEmailHTML(d: any, use80G: boolean): string {
  const dateStr = _formatDate(d.createdAt || new Date().toISOString());
  const amtFmt = `&#8377;${_formatAmount(d.amount || 0)}`;
  const donorName = esc(d.userName || "Valued Donor");
  const causeName = esc(d.causeName || "General Fund");
  const receiptNo = esc(d.receiptNo || "-");
  const txnType = (d.paymentId || "").startsWith("pay_") ? "Online / UPI" : "RTGS / NEFT";
  const attachmentLabel = use80G ? "Income Tax Deduction Certificate (PDF)" : "Donation Receipt (PDF)";
  const logoSvg = `<svg width="72" height="56" viewBox="0 0 66 51" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M24.9375 6.6929C24.9375 7.55853 25.5701 8.13562 26.4246 8.13562C26.8241 8.13562 27.2237 8.00245 27.5677 7.80268C27.6676 8.06903 27.7231 8.35758 27.7231 8.64612C27.7231 8.91247 27.6898 9.35639 27.5455 9.58944C27.4234 9.48956 27.2681 9.42297 27.1127 9.42297C26.8019 9.42297 26.5578 9.65603 26.5578 9.96677C26.5578 10.3552 26.8796 10.5661 27.2348 10.5661C28.2336 10.5661 28.4777 9.42297 28.4777 8.63502C28.4777 8.2466 28.3778 7.58073 28.1559 7.26999C28.2891 7.09242 28.3556 6.90376 28.3556 6.6929C28.3556 6.35996 28.1226 6.06032 27.7675 6.06032C27.3901 6.06032 27.1016 6.40435 27.1016 6.77058C27.1016 6.89266 27.1349 7.01474 27.1793 7.12572C27.0794 7.25889 26.5578 7.35877 26.3913 7.35877C26.1583 7.35877 25.9696 7.28109 25.8475 7.13681C25.8253 7.11462 25.7365 6.99254 25.6922 6.83717C25.6922 5.49433 28.5665 4.53991 28.6109 3.0306C28.6664 3.16378 28.7885 3.26366 28.9549 3.26366H29.7207V4.5732C29.4654 4.51771 29.2324 4.48442 29.0881 4.48442C28.6886 4.48442 27.5011 4.71748 27.5011 5.25017C27.5011 5.46103 27.6898 5.6164 27.9006 5.6164C28.0782 5.6164 28.4666 5.23908 29.0992 5.23908C29.3545 5.23908 29.5653 5.30566 29.7318 5.38335V6.45984C29.7318 6.6596 29.7096 6.85936 29.7096 7.04803C29.7096 7.64731 29.9426 8.03574 30.5197 8.2244C30.553 8.2244 30.5752 8.2466 30.6196 8.2466C30.8305 8.2466 31.0191 8.06903 31.008 7.85817C31.008 7.45865 30.4753 7.65841 30.4753 7.05913C30.4753 6.63741 30.4975 6.21569 30.4975 5.79397V5.46103C30.5752 5.39445 30.6196 5.29457 30.6196 5.18359C30.6196 5.08371 30.5641 5.00602 30.4975 4.92834V3.26366H31.3521V6.45984C31.3521 6.6596 31.3299 6.85936 31.3299 7.04803C31.3299 7.64731 31.5629 8.03574 32.14 8.2244C32.1733 8.2244 32.1955 8.2466 32.2399 8.2466C32.4508 8.2466 32.6394 8.06903 32.6283 7.85817C32.6283 7.45865 32.0956 7.65841 32.0956 7.05913C32.0956 6.63741 32.1178 6.21569 32.1178 5.79397V3.25256H33.6382C33.616 3.30805 33.5938 3.34134 33.5938 3.40793C33.5938 3.61879 33.7603 3.79635 33.9823 3.79635C34.1265 3.79635 34.2597 3.70757 34.3263 3.5744C34.4595 3.31915 34.8701 3.23036 35.1364 3.23036C35.3806 3.25256 35.6691 3.31915 35.8911 3.50781C35.8467 3.88514C35.7912 4.40674 35.1364 4.98382 34.7036 5.20578C34.4595 5.02822 34.0156 4.76187 33.727 4.76187C33.272 4.76187 32.9613 5.1281 32.9613 5.56092C32.9613 6.03812 33.3386 6.38216 33.8158 6.38216C34.0378 6.38216 34.4262 6.27118 34.6037 6.138C35.1364 6.6596 36.2129 8.49075 36.3572 9.23431C36.0465 9.23431 35.9022 9.44517 35.9022 9.67822C35.9022 9.98896 36.1463 10.2331 36.4571 10.2331C36.901 10.2331 37.123 9.7892 37.123 9.41188C37.123 8.43526 35.9133 6.54862 35.2696 5.76068C35.9244 5.30566 36.6014 4.62869 36.6014 3.78526C36.6014 3.59659 36.557 3.44122 36.5015 3.26366H37.4781V6.45984C37.4781 6.6596 37.4559 6.85936 37.4559 7.04803C37.4559 7.64731 37.689 8.03574 38.266 8.2244C38.2993 8.2244 38.3215 8.2466 38.3659 8.2466C38.5768 8.2466 38.7654 8.06903 38.7543 7.85817C38.7543 7.45865 38.2216 7.65841 38.2216 7.05913C38.2216 6.63741 38.2438 6.21569 38.2438 5.79397V3.25256H43.6374V4.32905H41.3401C41.1626 4.32905 40.9628 4.49552 40.9628 4.68418C40.9628 5.17249 41.3956 5.03931 41.5732 5.1059C41.9949 5.27237 42.1947 5.71628 42.1947 6.04922C42.1947 6.50423 41.9505 6.79278 41.4844 6.79278C40.8518 6.79278 40.2415 6.26008 39.9529 5.71629C40.1083 5.54982 40.2304 5.33896 40.2304 5.117C40.2304 4.81736 39.9862 4.5843 39.6866 4.5843C39.3203 4.5843 39.0873 4.91724 39.0873 5.26127C39.0873 6.41545 40.3635 7.54743 41.4955 7.54743C42.3612 7.54743 42.9604 6.90376 42.9604 6.04922C42.9604 5.72738 42.8495 5.37225 42.6608 5.1059H43.6374V6.47094C43.6374 6.6707 43.6152 6.87046 43.6152 7.05913C43.6152 7.65841 43.8483 8.04684 44.4254 8.2355C44.4587 8.2355 44.4808 8.2577 44.5252 8.2577C44.7361 8.2577 44.9248 8.08013 44.9137 7.86927C44.9137 7.46975 44.381 7.66951 44.381 7.07022C44.381 6.64851 44.4032 6.22679 44.4032 5.80507V3.26366H48.0987V2.509H28.9993C28.8439 2.509 28.6775 2.63108 28.6331 2.78645C28.511 2.16497 27.8784 1.83203 27.257 1.83203C26.3802 1.83203 25.6256 2.46461 25.6256 3.36354C25.6256 3.88514 25.8475 4.40674 26.2581 4.73967C25.6367 5.20578 24.9708 5.86056 24.9708 6.6818L24.9375 6.6929Z" fill="#ffffff"/><path d="M16.3018 3.27387H17.0675V6.47006C17.0675 6.66982 17.0453 6.86958 17.0453 7.05824C17.0453 7.65753 17.2784 8.04596 17.8555 8.23462C17.8888 8.23462 17.911 8.25681 17.9554 8.25681C18.1662 8.25681 18.3549 8.07925 18.3438 7.86839C18.3438 7.46887 17.8111 7.66863 17.8111 7.06934C17.8111 6.64762 17.8333 6.2259 17.8333 5.80419V3.26277H19.7754C19.7754 4.01743 20.3081 4.65001 21.0406 4.79428C21.0184 4.87196 20.4968 5.29368 20.3969 5.34917C20.1083 5.13831 19.8309 4.92745 19.4536 4.92745C18.4326 4.92745 18.4104 6.55884 19.6089 6.55884C19.8309 6.55884 20.1305 6.42567 20.3303 6.31469C20.8741 6.85848 21.8618 8.45658 22.0505 9.18904C21.7841 9.25562 21.6066 9.53307 21.6066 9.78832C21.6066 10.1324 21.8951 10.4098 22.2391 10.4098C22.683 10.4098 22.9161 10.0214 22.9161 9.62185C22.9161 8.67853 21.6066 6.56994 20.9629 5.87077C21.6953 5.32698 22.3945 4.51683 22.3945 3.55132C22.3723 3.26277H23.3489V6.45896C23.3489 6.65872 23.3267 6.85848 23.3267 7.04715C23.3267 7.64643 23.5598 8.03486 24.1369 8.22352C24.1702 8.22352 24.1924 8.24572 24.2367 8.24572C24.4476 8.24572 24.6363 8.06815 24.6252 7.85729C24.6252 7.45777 24.0925 7.65753 24.0925 7.05824C24.0925 6.63653 24.1147 6.21481 24.1147 5.79309V3.25168H24.8582C25.0469 3.25168 25.2467 3.09631 25.2467 2.89654C25.2467 2.67459 25.0913 2.49702 24.8582 2.49702H16.3129C16.1353 2.49702 15.9355 2.66349 15.9355 2.85215C15.9355 3.06301 16.0909 3.25168 16.3129 3.25168L16.3018 3.27387Z" fill="#ffffff"/><path d="M54.0802 26.5897H20.6091C20.1318 26.5897 19.7212 26.9892 19.7212 27.4664C19.7212 27.9436 20.154 28.3431 20.6091 28.3431H22.6511V33.315C21.7299 32.982 20.7311 32.8378 19.81 32.8378C19.7434 31.7835C20.4315 31.3729 21.4636 30.4295 21.4636 29.5417C21.4636 29.0423 21.0974 28.6872 20.6091 28.665C19.9765 28.6539 19.8655 29.353 19.466 29.8192C18.9888 28.1989 18.3229 26.6008 16.3586 26.6008C14.7272 26.6008 13.0625 27.8104 13.0625 29.5417C13.0625 31.5393 14.9269 32.527 16.7248 32.527C17.1576 32.527 17.6015 32.4937 18.0232 32.4161V33.0486C15.9479 33.5147 14.0835 35.1128 14.0835 37.3768C14.0835 38.9305 15.4152 39.9071 16.6915 39.9071C19.6102 39.9071 19.6102 36.9329 19.7656 34.6467C20.72 34.6467 21.7632 34.8132 22.6511 35.2238V35.7676C22.6511 36.2337 22.6178 36.6887 22.6178 37.1548C22.6178 38.5199 23.1505 39.4299 24.4822 39.8738C24.6931 39.9071C25.1925 39.9071 25.6142 39.5076 25.5809 39.0193C25.5698 38.076 24.3601 38.5532 24.3601 37.1659V36.5334C24.4711 36.6332 24.6043 36.6776 24.7375 36.6776C25.2369 36.6776 25.6475 36.267 25.6475 35.7565C25.5365 35.357C25.2258 34.9242 24.8484 34.5468 24.3934 34.2361V28.3653H26.3577V35.7565C26.3577 36.2226 26.3245 36.6776 26.3245 37.1438C26.3245 38.5088 26.8682 39.4188 28.1889 39.8627C28.4219 39.896C28.9214 39.896 29.332 39.4965 29.3098 39.0082C29.2987 38.0649 28.0668 38.5421 28.0668 37.1548C28.0668 36.1782 28.1112 35.2127 28.1112 34.2139V28.3542H38.2436 28.3542H46.8777V31.0288C46.1896 30.4628 45.3573 30.1077 44.414 30.1077C41.1512 30.1077 39.2757 33.3261 39.4421 36.3669C39.5087 37.6653 40.3633 39.3855 41.7394 39.8627C41.9835 39.896C42.483 39.896 42.8714 39.5187 42.8714 39.0193C42.8714 38.6864 42.6605 38.3867 42.3609 38.2313C41.7061 37.854 41.24 36.9773 41.1845 36.3003C41.018 34.336 42.2055 31.8612 44.3696 31.8612C45.4128 31.8612 46.234 32.8378 46.8666 33.5258V35.7565C46.8666 36.2226 46.8333 36.6776 46.8333 37.1438C46.8333 38.5088 47.3771 39.4188 48.6978 39.8627C48.9308 39.896C49.4302 39.896 49.8408 39.4965 49.8186 39.0082C49.8075 38.0649 48.5757 38.5421 48.5757 37.1548C48.5757 36.1782 48.6201 35.2127 48.6201 34.2139V28.3542H54.0358C54.4686 28.3542 54.9237 27.988 54.9237 27.533C54.9237 27.0225 54.5574 26.6119 54.0358 26.6119L54.0802 26.5897Z" fill="#ffffff"/><path d="M10.9425 17.2579C11.8858 16.3145 12.9179 15.2602 12.8291 13.8286C12.5517 12.7854 11.8858 12.0751 11.8858 12.0751C11.2088 11.4648 10.1989 11.2539 9.31111 11.2539C8.42328 11.2539 7.52436 11.3982 6.72531 11.72C6.05944 12.0308C5.38247 12.4636 4.72769 13.0074 4.32817 13.8286C4.07292 14.5944 4.05072 14.7719 4.07292 14.9051C4.05072 15.0494 4.00633 15.1826 4.00633 15.3379C4.00633 16.3922 4.58342 17.613 5.79309 17.613C6.39237 17.613 6.91397 17.2024 6.91397 16.592C6.91397 15.9816 6.34798 15.349 5.7598 15.2713C5.7598 13.5512 8.03486 13.0296 9.3888 13.0296C10.0214 13.0296 10.8759 13.2071 11.0757 13.8397C11.109 14.1394C11.109 14.8829 9.3777 16.3367 8.80061 16.7252C8.53426 16.9027 8.36779 17.1913 8.36779 17.502C8.36779 17.8793 8.64524 18.2456 9.00037 18.3454C10.4653 18.7228 12.1522 19.8437 12.1522 21.5305C12.1522 23.5947 10.1546 24.3827 8.38999 24.3827C5.10502 24.3827 1.75346 22.5182 1.75346 19.0002V18.6562C1.85334 18.6451C2.43043 18.6451 2.99642 17.9237 2.99642 17.3688C2.99642 16.7584 2.5858 16.2479 1.94213 16.2479C0.643677 16.2479 0 17.9126 0 19.0224C0 23.1841 4.53903 26.1361 8.37889 26.1361C11.1312 26.1361 13.9056 24.6823 13.9056 21.5638C13.9056 19.3554 12.6849 18.3122 10.9869 17.269L10.9425 17.2579Z" fill="#ffffff"/><path d="M64.2998 12.0788H14.0154C13.5382 12.0788 13.1387 12.4784 13.1387 12.9556C13.1387 13.4328 13.5493 13.8323 14.0154 13.8323H44.8786V18.5822C44.6788 20.8462 42.77 22.9104 40.4061 22.9104C39.1077 22.9104 38.1311 22.1335 38.1311 20.7796C38.1311 18.9151 39.9289 16.8731 41.8267 16.8731C42.3594 16.9064C42.315 17.5501 42.8366 17.994 43.447 17.994C44.1017 17.994 44.6344 17.4835 44.6344 16.8065C44.6344 15.4748 42.9808 15.1086 41.9265 15.1086C40.2952 15.1086 38.7526 15.9853 37.6983 17.2504C37.6872 16.7399 37.2876 16.3293 36.7882 16.3293H31.0395C30.6067 16.3293 30.1628 16.7066 30.1628 17.1395C30.1628 18.2825 31.1505 17.9607 31.5611 18.1161C32.5377 18.4934 32.9928 19.5366 32.9928 20.2913C32.9928 21.3456 32.4157 22.0114 31.3614 22.0114C29.8965 22.0114 28.5092 20.7685 27.8322 19.5144C28.1763 19.1371 28.4648 18.6377 28.4648 18.1161C28.4648 17.428 27.8877 16.8953 27.2108 16.8953C26.9777 16.5735 26.667 16.3293 26.2896 16.3293H20.5299C20.1192 16.3293 19.6531 16.7066 19.6531 17.1395C19.6531 18.2825 20.6408 17.9607 21.0736 18.1161C22.0503 18.4934 22.5053 19.5366 22.5053 20.2913C22.5053 21.3456 21.9282 22.0114 20.8739 22.0114C19.3868 22.0114 17.9995 20.7685 17.3226 19.5144C17.6888 19.1371 17.9662 18.6377 17.9662 18.1161C17.9662 17.428 17.3892 16.8953 16.7122 16.8953C15.8576 16.8953 15.3139 17.6722 15.3139 18.4601C15.3139 21.1347 18.2881 23.7538 20.8961 23.7538C22.9048 23.7538 24.2809 22.2556 24.2809 20.2913C24.2809 19.5366 24.0146 18.7265 23.5929 18.0939H25.8679C25.8568 18.2049 25.8346 18.338 25.8346 18.4601C25.8346 21.1347 28.8089 23.7538 31.3947 23.7538C33.4034 23.7538 34.7795 22.2556 34.7795 20.2913C34.7795 19.5366 34.5354 18.7265 34.0914 18.0939H36.5996C36.7993 18.0939 37.0102 18.0606 37.1988 17.9829C36.6662 18.8263 36.3776 19.803 36.3776 20.7685C36.3776 23.1101 38.1311 24.6749 40.3839 24.6749C42.0819 24.6749 43.68 23.8981 44.8453 22.6995C44.8564 24.0201 45.4224 24.9302 46.7319 25.3408C46.9428 25.3852C47.4422 25.3852 47.8528 24.9746 47.8306 24.4752C47.8195 23.554 46.5877 24.0312 46.5877 22.6218C46.5877 21.6452 46.632 20.6797 46.632 19.7031V13.8212H58.8286V16.3182C58.1849 16.751 56.8532 17.6167 56.498 17.8497C56.1318 16.1518 54.8334 15.1308 53.0799 15.1308C47.3978 15.1308 46.3102 25.3852 54.7668 25.3852C55.9099 25.3852 57.4525 24.8414 57.4525 23.4542C57.4525 22.8882 57.0418 22.2667 56.4093 22.2667C55.6546 22.2667 55.133 22.8327 55.133 23.5873C54.7224 23.5984C48.5853 23.5984 49.7505 16.8842 53.0244 16.8842C54.1453 16.8842 54.789 17.5723 54.789 18.6488C54.7779 19.0261C54.2785 19.359 53.0799 20.0027 53.0799 20.6575C53.0799 21.1569 53.4794 21.5453 53.9899 21.5453C54.1231 21.5453 54.2674 21.512 54.3894 21.4343C55.5991 20.6131 57.5634 19.2592 58.8286 18.3935V21.2346C58.8286 21.6785 58.7953 22.1446 58.7953 22.5996C58.7953 23.9647 59.328 24.8969 60.6597 25.3186C60.8706 25.363C61.37 25.363 61.7917 24.9524 61.7584 24.453C61.7473 23.5318 60.5377 24.009 60.5377 22.5996C60.5377 21.623 60.571 20.6575 60.571 19.6809V13.8101H64.2888C64.766 13.8101 65.1766 13.4106 65.1766 12.9334C65.1766 12.4562 64.7438 12.0566 64.2888 12.0566L64.2998 12.0788Z" fill="#ffffff"/><path d="M30.6403 42.5047C30.6403 42.2051 30.3962 41.9609 30.0965 41.9609C29.7969 41.9609 29.5527 42.2051 29.5527 42.5047C29.5527 42.8044 29.7969 43.0485 30.0965 43.0485C30.3962 43.0485 30.6403 42.8044 30.6403 42.5047Z" fill="#ffffff"/></svg>`;

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Thank You - ${donorName}</title></head>
<body style="margin:0;padding:0;background:#f0f4f8;font-family:Arial,Helvetica,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f4f8;padding:32px 0">
<tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 32px rgba(0,0,0,.10)">

  <!-- Header -->
  <tr><td style="background:linear-gradient(135deg,#0a2036 0%,#13345a 100%);padding:36px 40px;text-align:center">
    <div style="margin-bottom:16px">${logoSvg}</div>
    <div style="font-size:26px;font-weight:900;color:#ffffff;letter-spacing:0.5px;line-height:1.2">SHIKSHARAJ,<br>UJJWAL BHARAT FOUNDATION</div>
    <div style="margin-top:20px;display:inline-block;background:rgba(255,255,255,.12);border-radius:8px;padding:6px 20px">
      <div style="font-size:11px;color:rgba(255,255,255,.65);letter-spacing:2px;text-transform:uppercase">Donation Received</div>
      <div style="font-size:36px;font-weight:900;color:#ffffff;margin-top:2px">${amtFmt}</div>
    </div>
  </td></tr>

  <!-- Greeting -->
  <tr><td style="padding:36px 40px 0">
    <div style="font-size:22px;font-weight:700;color:#0a2036;margin-bottom:12px">Thank you, ${donorName}!</div>
    <div style="font-size:15px;color:#445566;line-height:1.8">
      Your generous contribution of <strong>${amtFmt}</strong> towards <strong>${causeName}</strong> has been successfully received.
      Every rupee you give goes directly toward bringing quality education, practical skills, and brighter futures to children in underserved communities across Maharashtra.
    </div>
  </td></tr>

  <!-- Donation Details -->
  <tr><td style="padding:24px 40px 0">
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e2e8f0;border-radius:8px;overflow:hidden">
      <tr style="background:#f8fafc">
        <td colspan="2" style="padding:12px 16px;font-size:11px;font-weight:700;letter-spacing:2px;color:#64748b;text-transform:uppercase">Donation Summary</td>
      </tr>
      ${[
        ["Receipt No.", receiptNo],
        ["Cause", causeName],
        ["Amount", amtFmt],
        ["Payment Method", txnType],
        ["Date", dateStr],
      ].map(([l, v]) => `<tr style="border-top:1px solid #f1f5f9">
        <td style="padding:11px 16px;font-size:13px;color:#64748b;width:45%">${l}</td>
        <td style="padding:11px 16px;font-size:13px;color:#0f172a;font-weight:600">${v}</td>
      </tr>`).join("")}
    </table>
  </td></tr>

  <!-- Impact -->
  <tr><td style="padding:24px 40px 0">
    <div style="background:#f0fdf4;border-left:4px solid #16a34a;border-radius:0 8px 8px 0;padding:16px 20px">
      <div style="font-size:13px;font-weight:700;color:#15803d;margin-bottom:6px">Your Impact</div>
      <div style="font-size:13px;color:#166534;line-height:1.8">
        Your support for <strong>${causeName}</strong> helps provide real, teacher-led learning experiences to children who deserve better opportunities.
        Together, we are building stronger classrooms, more confident students, and more empowered communities, one donation at a time.
      </div>
    </div>
  </td></tr>

  <!-- Attachment notice -->
  <tr><td style="padding:24px 40px 0">
    <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:14px 20px">
      <div style="font-size:13px;font-weight:700;color:#1e40af;margin-bottom:4px">&#128206; Receipt Attached</div>
      <div style="font-size:12px;color:#1e3a8a;line-height:1.7">
        Your <strong>${attachmentLabel}</strong> is attached to this email for your records.
        ${use80G ? "This certificate is eligible for tax deduction under Section 133(1)(b) of the Income Tax Act, 2025." : "Please keep it for your records."}
      </div>
    </div>
  </td></tr>

  <!-- Footer -->
  <tr><td style="padding:32px 40px;border-top:1px solid #e2e8f0;margin-top:32px;text-align:center">
    <div style="font-size:13px;font-weight:700;color:#0a2036;margin-bottom:6px">Shiksharaj, Ujjwal Bharat Foundation</div>
    <div style="font-size:11px;color:#94a3b8;line-height:1.9">
      Plot 89, Sr. No. 412, Neharu Nagar, Prasad Apt, Jalgaon, Maharashtra, 425001<br>
      Reg. No. U85499MR2026NPL474075 &nbsp;&middot;&nbsp; PAN: ABSCS9855K<br>
      <a href="mailto:contact@shiksharaj.org" style="color:#64748b;text-decoration:none">contact@shiksharaj.org</a> &nbsp;&middot;&nbsp;
      <a href="https://www.ujjwalawadekar.com/" style="color:#64748b;text-decoration:none">ujjwalawadekar.com</a><br>
      <span style="font-size:10px;color:#cbd5e1">This is a computer-generated email. The attached receipt is valid without physical signature as per IT Act 2000.</span>
    </div>
  </td></tr>

</table>
</td></tr>
</table>
</body></html>`;
}

// ─── Cause 80G default set ────────────────────────────────────────────────────
const DEFAULT_80G_CAUSES = new Set(["ujjwal-sanvaad", "shikshak-unnati", "unhali-shala", "shikshan-saath", "shala-abhiyan"]);

async function getCause80GEnabled(causeId: string): Promise<boolean> {
  try {
    const settings: any = await kv.get(`cause-settings:${causeId}`);
    if (settings && typeof settings.enable80G === "boolean") return settings.enable80G;
    return DEFAULT_80G_CAUSES.has(causeId);
  } catch { return true; }
}

// ─── Simple notification email templates ──────────────────────────────────────
function emailWrap(title: string, color: string, body: string) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,sans-serif">
<div style="max-width:600px;margin:0 auto;padding:20px">
  <div style="background:${color};border-radius:12px 12px 0 0;padding:24px;text-align:center">
    <img src="https://raw.githubusercontent.com/ThirdMeta-Dev/donation-portal/main/public/favicon.png" alt="Ujjwal Bharat" style="height:44px;width:auto;margin-bottom:8px;display:block;margin-left:auto;margin-right:auto;filter:brightness(0) invert(1)" />
    <h1 style="color:#fff;margin:0;font-size:20px;font-weight:800">${title}</h1>
    <p style="color:rgba(255,255,255,.8);margin:4px 0 0;font-size:12px">Ujjwal Bharat</p>
  </div>
  <div style="background:#fff;padding:24px;border-left:1px solid #e2e8f0;border-right:1px solid #e2e8f0;border-bottom:1px solid #e2e8f0;border-radius:0 0 12px 12px">
    ${body}
  </div>
</div>
</body></html>`;
}

function donationFailedHtml(d: any) {
  return emailWrap("❌ Payment Failed", "linear-gradient(135deg,#dc2626,#b91c1c)", `
    <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
      ${[
        ["Donor Name", d.userName || "Unknown"],
        ["Email", d.userEmail || "Unknown"],
        ["Amount Attempted", `&#8377;${(d.amount||0).toLocaleString("en-IN")}`],
        ["Cause", d.causeName || "Unknown"],
        ["Error", d.errorDescription || "Payment failed"],
        ["Date", new Date().toLocaleString("en-IN")],
      ].map(([l,v]) => `<tr><td style="padding:8px 12px;background:#f8fafc;font-size:13px;font-weight:600;width:40%;color:#475569">${l}</td><td style="padding:8px 12px;font-size:13px;color:#0f172a">${v}</td></tr>`).join("")}
    </table>
    <div style="background:#fee2e2;border:1px solid #fca5a5;border-radius:8px;padding:12px;text-align:center">
      <strong style="color:#dc2626">This payment was NOT captured. Please follow up if needed.</strong>
    </div>
  `);
}

function signupHtml(u: any) {
  return emailWrap("🎉 New Supporter Registration", "linear-gradient(135deg,#4338CA,#3730A3)", `
    <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
      ${[
        ["Name", esc(u.name)],
        ["Email", esc(u.email)],
        ["Phone", esc(u.phone || "Not provided")],
        ["Donor Type", esc(u.donorType || "Indian")],
        ["Country", esc(u.country || "India")],
        ["Registered At", new Date().toLocaleString("en-IN")],
      ].map(([l,v]) => `<tr><td style="padding:8px 12px;background:#f8fafc;font-size:13px;font-weight:600;width:40%;color:#475569">${l}</td><td style="padding:8px 12px;font-size:13px;color:#0f172a">${v}</td></tr>`).join("")}
    </table>
    <div style="background:#ccfbf1;border:1px solid #5eead4;border-radius:8px;padding:12px;text-align:center">
      <strong style="color:#4338CA">New supporter registered on Ujjwal Bharat portal.</strong>
    </div>
  `);
}

// ─── Demo Course Seed ─────────────────────────────────────────────────────────
const DEMO_COURSE = {
  id: "course-digital-001",
  title: "Digital Literacy for Rural Youth",
  description: "Learn essential computer, internet, and UPI skills to unlock opportunities in today's digital India.",
  longDescription: "This comprehensive course covers everything from basic computer operations to internet safety, email communication, government portal navigation, and digital payments. Designed for first-time learners in rural communities.\n\nBy the end you will confidently use smartphones, stay safe online, make UPI payments, and access government services from your phone.",
  instructor: "Meera Desai",
  instructorBio: "M.Ed from TISS Mumbai. 10+ years teaching digital and vocational skills to communities across North Maharashtra.",
  thumbnail: "https://images.unsplash.com/photo-1604177091072-b7b677a077f6?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&w=800",
  category: "Technology",
  level: "beginner",
  durationHours: 8,
  language: "Hindi / English",
  certificate: true,
  price: 0,
  tags: ["Computer Basics", "Internet Safety", "UPI Payments", "Aadhaar & DigiLocker", "WhatsApp & Email"],
  enrolledCount: 1240,
  rating: 4.8,
  lessons: [
    { id: "l1", title: "Introduction: Computers & Smartphones", type: "video", duration: "18 min", thumbnail: "https://images.unsplash.com/photo-1531297484001-80022131f5a1?w=800", order: 1, videoUrl: "https://www.youtube.com/embed/CkZyZFa5qO0", content: "" },
    { id: "l2", title: "Using the Internet Safely", type: "video", duration: "22 min", thumbnail: "https://images.unsplash.com/photo-1563986768609-322da13575f3?w=800", order: 2, videoUrl: "https://www.youtube.com/embed/aH1MusKeBjI", content: "" },
    { id: "l3", title: "Email & WhatsApp Communication", type: "video", duration: "20 min", thumbnail: "https://images.unsplash.com/photo-1611532736597-de2d4265fba3?w=800", order: 3, videoUrl: "https://www.youtube.com/embed/WFQIivDsGCU", content: "" },
    { id: "l4", title: "UPI, Paytm & Digital Payments", type: "video", duration: "25 min", thumbnail: "https://images.unsplash.com/photo-1556742049-0cfed4f6a45d?w=800", order: 4, videoUrl: "https://www.youtube.com/embed/vsgDPGhXpDE", content: "" },
    {
      id: "l5", title: "Aadhaar, DigiLocker & Government Portals", type: "reading", duration: "15 min",
      thumbnail: "https://images.unsplash.com/photo-1551434678-e076c223a692?w=800", order: 5, videoUrl: "",
      content: `## Aadhaar Card — India's Universal Identity\n\nYour Aadhaar number is a 12-digit unique identity number issued by UIDAI.\n\n## DigiLocker — Your Digital Document Wallet\n\nDigiLocker is a secure cloud platform by the Government of India to store and share official documents digitally.\n\n## Key Tip: Never Share Your OTP!\nGovernment portals will NEVER call you asking for your OTP. If someone calls asking — it is fraud.`
    },
    { id: "l6", title: "Live Q&A Session with Instructor", type: "live", duration: "45 min", thumbnail: "https://images.unsplash.com/photo-1517048676732-d65bc937f952?w=800", order: 6, videoUrl: "", content: "", jitsiRoom: "AKF-Digital-Literacy-QnA" },
  ],
  quiz: {
    id: "q-digital-001", title: "Digital Literacy Assessment", passingScore: 60,
    questions: [
      { id: "qq1", question: "What does 'UPI' stand for?", options: ["Unified Payment Interface", "Universal Payment India", "United Pay Interface", "Union Payment Index"], correctIndex: 0, explanation: "UPI stands for Unified Payment Interface — India's real-time payment system." },
      { id: "qq2", question: "Which of these is a strong password?", options: ["123456", "MyName1990", "Tr#8k$mP!2", "password123"], correctIndex: 2, explanation: "A strong password mixes uppercase, lowercase, numbers, and symbols." },
      { id: "qq3", question: "What is DigiLocker used for?", options: ["Storing digital money", "Storing official documents like Aadhaar and PAN", "Locking your phone", "Sending money online"], correctIndex: 1, explanation: "DigiLocker is a government platform for securely storing digital documents." },
      { id: "qq4", question: "If you receive an OTP you did NOT request, you should:", options: ["Share it with the caller", "Ignore it and never share", "Enter it on any website", "Call back the number"], correctIndex: 1, explanation: "Never share OTPs. Banks and government agencies will NEVER ask for your OTP." },
      { id: "qq5", question: "Which is NOT a safe internet practice?", options: ["Using 'https://' websites", "Keeping apps updated", "Clicking all links in SMS", "Using different passwords"], correctIndex: 2, explanation: "Never click unknown links in SMS or emails — they could be phishing attacks." },
    ],
  },
};

async function seed() {
  try {
    // Ensure KV profiles exist for admin accounts (auth accounts managed via Supabase dashboard)
    const adminMeta: Record<string, { name: string; donorType: string; country: string }> = {
      "seo@hexanovate.com":   { name: "Admin",      donorType: "indian", country: "India" },
      "admin@ashakiran.org":  { name: "Admin User", donorType: "indian", country: "India" },
      "admin@shiksharaj.org": { name: "Admin User", donorType: "indian", country: "India" },
    };
    try {
      const { data: { users } } = await supabase.auth.admin.listUsers({ perPage: 1000 });
      for (const u of (users || [])) {
        const meta = adminMeta[u.email || ""];
        if (meta) {
          const existing: any = await kv.get(`user:${u.id}`);
          if (!existing) {
            await kv.set(`user:${u.id}`, {
              id: u.id, name: meta.name, email: u.email,
              phone: "", donorType: meta.donorType, country: meta.country,
              createdAt: new Date().toISOString(), active: true,
            });
            console.log(`[seed] Created KV profile for ${u.email}`);
          }
        }
      }
    } catch (e) { console.log("[seed] listUsers error:", e); }

    // Seed demo course
    const courseSeeded = await kv.get("courses_v4_seeded");
    if (!courseSeeded) {
      await kv.set(`course:${DEMO_COURSE.id}`, DEMO_COURSE);
      await kv.set("courses_index", [DEMO_COURSE.id]);
      await kv.set("courses_v4_seeded", true);
      console.log("[seed] Demo course seeded");
    }
  } catch (e) { console.log("[seed] Error:", e); }
}
seed().catch(console.log);

// ─── Health ───────────────────────────────────────────────────────────────────
app.get("/make-server-a0af4170/health", (c) => c.json({ status: "ok", v: "v2-admin-set", time: new Date().toISOString() }));

// ─── Cause Stats (live raised + donors from real donations) ───────────────────
app.get("/make-server-a0af4170/causes/stats", async (c) => {
  try {
    const allDonations = await kv.getByPrefix("donation:");
    const stats: Record<string, { raised: number; donorEmails: Set<string> }> = {};
    for (const d of (allDonations || []).filter((d: any) => d && d.status === "success")) {
      const cid = d.causeId || "general";
      if (!stats[cid]) stats[cid] = { raised: 0, donorEmails: new Set() };
      stats[cid].raised += Number(d.amount) || 0;
      if (d.userEmail) stats[cid].donorEmails.add(d.userEmail);
    }
    const result: Record<string, { raised: number; donors: number }> = {};
    for (const [cid, s] of Object.entries(stats)) {
      result[cid] = { raised: s.raised, donors: s.donorEmails.size };
    }
    return cachedJson(c, { stats: result }, 30);
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ─── Cause Settings (80G toggle per cause) ────────────────────────────────────
app.get("/make-server-a0af4170/causes/settings", async (c) => {
  try {
    const CAUSE_IDS = ["ujjwal-sanvaad", "shikshak-unnati", "unhali-shala", "shikshan-saath", "shala-abhiyan", "general"];
    const settings: Record<string, { enable80G: boolean }> = {};
    for (const id of CAUSE_IDS) {
      settings[id] = { enable80G: await getCause80GEnabled(id) };
    }
    return cachedJson(c, { settings }, 120);
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.post("/make-server-a0af4170/causes/:id/toggle-80g", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin access required" }, 401);
    const causeId = c.req.param("id");
    const { enable80G } = await c.req.json();
    await kv.set(`cause-settings:${causeId}`, {
      enable80G: !!enable80G,
      updatedAt: new Date().toISOString(),
      updatedBy: user.email,
    });
    console.log(`[causes] 80G toggle: causeId=${causeId} enable80G=${enable80G} by=${user.email}`);
    return c.json({ success: true, causeId, enable80G: !!enable80G });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ─── Default seed data ────────────────────────────────────────────────────────
const CAUSES_SEED_VERSION = "v3-home-programs";

const DEFAULT_CAUSES_SEED = [
  { id: "ujjwal-sanvaad", title: "Ujjwal Sanvaad", category: "Education", description: "Open dialogue sessions between teachers, students, and parents — creating transparent, honest conversations that strengthen the school community.", longDescription: "Ujjwal Sanvaad (Bright Dialogue) brings together teachers, students, parents, and village leaders for structured conversations about learning, school challenges, and community expectations.\n\nThese sessions break down barriers between schools and families, ensuring every child's voice is heard. ₹500 sponsors one Sanvaad session for an entire village community.", image: "https://images.unsplash.com/photo-1528082414335-adbd64f18d12?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&w=800", goal: 3000000, raised: 1200000, donors: 2100, impact: "₹500 = 1 community dialogue session for an entire village", impactItems: ["180+ villages covered", "5,200+ participants", "Teacher-parent connect", "Monthly sessions"], tag: "80G Eligible", urgent: false, enable80G: true, updates: [{ date: "2026-02-10", title: "Sanvaad in Raver Taluka", desc: "300 parents and 45 teachers gathered for an open school dialogue in Raver." }] },
  { id: "shikshak-unnati", title: "Shikshak Unnati Manch", category: "Education", description: "Continuous professional development for ZP government school teachers — workshops, peer learning circles, and resource kits to unlock every teacher's potential.", longDescription: "Shikshak Unnati (Teacher Progress) is Ujjwala Wadekar's flagship teacher-upliftment program. It connects 340+ government school teachers across Jalgaon and North Maharashtra for monthly workshops, peer mentoring, and access to a shared resource library.\n\nOne inspired teacher transforms hundreds of students. ₹1,000 funds one teacher's complete monthly training and resource support.", image: "https://images.unsplash.com/photo-1708593343442-7595427ddf7b?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&w=800", goal: 4000000, raised: 2100000, donors: 3240, impact: "₹1,000 = 1 teacher's workshop + resource kit for a month", impactItems: ["340+ teachers connected", "Monthly workshops", "6 districts covered", "Shared resource library"], tag: "80G Eligible", urgent: true, enable80G: true, updates: [{ date: "2026-02-20", title: "Teacher Summit in Jalgaon", desc: "200 teachers from Khandesh gathered for a 2-day Shikshak Unnati summit." }] },
  { id: "unhali-shala", title: "Ujjwal Unhali Shibir", category: "Education", description: "Summer school camps for government school children — keeping learning alive during vacations through activities, experiments, art, and life-skills sessions.", longDescription: "Unhali Shala (Summer School) ensures children from marginalized communities don't lose learning momentum during the long summer break. Our camps run hands-on science, language, art, and life-skills sessions across 40+ villages in Jalgaon.\n\nChildren return to school with renewed curiosity and a head start on the next academic year. ₹300 sponsors one child's full Unhali Shala summer camp experience.", image: "https://images.unsplash.com/photo-1599376672737-bd66af54c8f5?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&w=800", goal: 2000000, raised: 780000, donors: 1850, impact: "₹300 = 1 child's full Unhali Shala summer camp", impactItems: ["4,500+ children enrolled", "40+ villages", "Science, art & life skills", "6-week program"], tag: "80G Eligible", urgent: true, enable80G: true, updates: [{ date: "2026-01-15", title: "Unhali Shala 2026 Announced", desc: "Registration open for summer camps across 42 villages in Jalgaon district." }] },
  { id: "shikshan-saath", title: "Ujjwal ShikshanSaath", category: "Education", description: "Peer-learning support groups where older students mentor younger ones — building confidence, reducing dropout, and creating a culture of mutual learning.", longDescription: "ShikshanSaath (Learning Together) pairs senior students with struggling juniors within government schools for guided peer-mentoring sessions. This approach not only lifts the younger learners — it deepens the knowledge and leadership skills of the mentors.\n\nEvery ₹200 funds one month of ShikshanSaath mentoring for a pair of students, including session materials and facilitator support.", image: "https://images.unsplash.com/photo-1692269725827-699e04a11cdf?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&w=800", goal: 1500000, raised: 620000, donors: 1480, impact: "₹200 = 1 month of peer-mentoring for a student pair", impactItems: ["2,800+ student pairs", "Dropout reduction", "Leadership development", "All grade levels"], tag: "80G Eligible", urgent: false, enable80G: true, updates: [] },
  { id: "shala-abhiyan", title: "Ujjwal Shala Abhiyan", category: "Education", description: "A holistic school transformation campaign — upgrading infrastructure, libraries, labs, and teaching quality in the most under-resourced ZP schools of Jalgaon.", longDescription: "Shala Abhiyan (School Campaign) is a comprehensive effort to transform the most under-resourced ZP schools in Jalgaon. Each adopted school receives infrastructure improvements (blackboards, clean toilets, drinking water), a curated library, a science lab kit, and quarterly teacher mentor visits.\n\n₹25,000 fully sponsors one school for an entire academic year — with transparent impact reports shared every term.", image: "https://images.unsplash.com/photo-1763637675793-da207ba1fe18?crop=entropy&cs=tinysrgb&fit=max&fm=jpg&w=800", goal: 5000000, raised: 1800000, donors: 2300, impact: "₹25,000 = 1 school transformed for a full academic year", impactItems: ["35 schools covered", "Jalgaon & Dhule", "Infrastructure + library + lab", "Quarterly reports"], tag: "80G Eligible", urgent: true, enable80G: true, updates: [{ date: "2026-01-28", title: "New School in Yawal Transformed", desc: "320 students benefit from library, lab upgrades, and clean drinking water." }] },
];

async function seedCausesIfEmpty() {
  try {
    const seededVersion = await kv.get("causes_seed_version") as string | null;
    if (seededVersion === CAUSES_SEED_VERSION) return;
    console.log(`[causes] Seeding causes (${CAUSES_SEED_VERSION})...`);
    const ids = DEFAULT_CAUSES_SEED.map((c: any) => c.id);
    await kv.set("causes_index", ids);
    for (const cause of DEFAULT_CAUSES_SEED) {
      const now = new Date().toISOString();
      await kv.set(`cause:${cause.id}`, { ...cause, createdAt: now, updatedAt: now });
      await kv.set(`cause-settings:${cause.id}`, { enable80G: true, updatedAt: now, updatedBy: "system" });
    }
    await kv.set("causes_seed_version", CAUSES_SEED_VERSION);
    console.log(`[causes] Seeded ${ids.length} causes`);
  } catch (e) { console.log("[causes] Seed error:", e); }
}

// GET /causes — Public: list all causes
app.get("/make-server-a0af4170/causes", async (c) => {
  try {
    await seedCausesIfEmpty();
    const index = (await kv.get("causes_index") as string[] | null) || [];
    const causes = await kv.mget(index.map((id: string) => `cause:${id}`));
    return cachedJson(c, { causes: (causes || []).filter(Boolean) }, 120);
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// POST /causes/admin — Admin: create cause
app.post("/make-server-a0af4170/causes/admin", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin access required" }, 401);
    const body = await c.req.json();
    if (!body.title) return c.json({ error: "Title is required" }, 400);
    const id = `cause-${Date.now()}`;
    const now = new Date().toISOString();
    const cause = {
      id, title: body.title, category: body.category || "Education",
      description: body.description || "", longDescription: body.longDescription || "",
      image: body.image || "", goal: Number(body.goal) || 1000000,
      raised: Number(body.raised) || 0, donors: Number(body.donors) || 0,
      impact: body.impact || "", impactItems: body.impactItems || [],
      tag: body.tag || "Donate Now", urgent: !!body.urgent,
      enable80G: body.enable80G !== false,
      updates: body.updates || [],
      createdAt: now, updatedAt: now,
    };
    await kv.set(`cause:${id}`, cause);
    const index = (await kv.get("causes_index") as string[] | null) || [];
    await kv.set("causes_index", [...index, id]);
    await kv.set(`cause-settings:${id}`, { enable80G: cause.enable80G, updatedAt: now, updatedBy: user.email });
    console.log(`[causes] Created: ${id} "${cause.title}" by ${user.email}`);
    return c.json({ success: true, cause });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// PUT /causes/admin/:id — Admin: update cause
app.put("/make-server-a0af4170/causes/admin/:id", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin access required" }, 401);
    const id = c.req.param("id");
    const body = await c.req.json();
    const now = new Date().toISOString();
    const existing = (await kv.get(`cause:${id}`) as any) || {};
    const updated = {
      ...existing, ...body, id,
      goal: Number(body.goal ?? existing.goal ?? 1000000),
      raised: Number(body.raised ?? existing.raised ?? 0),
      donors: Number(body.donors ?? existing.donors ?? 0),
      impactItems: body.impactItems ?? existing.impactItems ?? [],
      updates: body.updates ?? existing.updates ?? [],
      updatedAt: now, createdAt: existing.createdAt || now,
    };
    await kv.set(`cause:${id}`, updated);
    const index = (await kv.get("causes_index") as string[] | null) || [];
    if (!index.includes(id)) await kv.set("causes_index", [...index, id]);
    if (typeof updated.enable80G === "boolean") {
      await kv.set(`cause-settings:${id}`, { enable80G: updated.enable80G, updatedAt: now, updatedBy: user.email });
    }
    console.log(`[causes] Updated: ${id} by ${user.email}`);
    return c.json({ success: true, cause: updated });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// DELETE /causes/admin/:id — Admin: delete cause
app.delete("/make-server-a0af4170/causes/admin/:id", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin access required" }, 401);
    const id = c.req.param("id");
    await kv.del(`cause:${id}`);
    const index = (await kv.get("causes_index") as string[] | null) || [];
    await kv.set("causes_index", index.filter((i: string) => i !== id));
    console.log(`[causes] Deleted: ${id} by ${user.email}`);
    return c.json({ success: true });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ═══════════════ AUTH ═════════════════════════════════════════════════════════
app.post("/make-server-a0af4170/auth/signup", async (c) => {
  try {
    // Rate limit: max 5 signups per IP per hour
    const ip = c.req.header("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    const ratKey = `rate:signup:${ip}`;
    const attempts = ((await kv.get(ratKey) as number | null) || 0);
    if (attempts >= 5) return c.json({ error: "Too many signup attempts. Please try again later." }, 429);
    await kv.set(ratKey, attempts + 1);
    setTimeout(() => kv.set(ratKey, Math.max(0, attempts)).catch(() => {}), 3600_000);

    const { name, email, password, phone, donorType, country } = await c.req.json();
    if (!name || !email || !password) return c.json({ error: "Name, email and password required." }, 400);
    const { data, error } = await supabase.auth.admin.createUser({
      email, password,
      user_metadata: { name, phone, donorType, country },
      email_confirm: true,
    });
    if (error) return c.json({ error: error.message }, 400);

    // Store user profile in KV for admin user management
    const userProfile = {
      id: data.user!.id, name, email,
      phone: phone || "", donorType: donorType || "indian",
      country: country || "India",
      createdAt: new Date().toISOString(), active: true,
    };
    await kv.set(`user:${data.user!.id}`, userProfile);
    console.log(`[signup] New donor KV profile saved: ${email} id=${data.user!.id}`);

    // Notify admin about new signup (non-blocking)
    sendEmail(
      `🎉 New Donor Registration: ${name} (${email})`,
      signupHtml({ name, email, phone, donorType, country }),
      NOTIFY_EMAILS,
    ).catch(e => console.log("[signup] Email error:", e));

    return c.json({ success: true, userId: data.user?.id });
  } catch (e) { return c.json({ error: "Signup failed: " + e }, 500); }
});

// ─── Admin: List all users ────────────────────────────────────────────────────
app.get("/make-server-a0af4170/admin/users", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) {
      console.log("[admin/users] Unauthorized, email=", user?.email);
      return c.json({ error: "Admin access required" }, 401);
    }

    const { data: { users }, error } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    if (error) {
      console.log("[admin/users] listUsers error:", error);
      return c.json({ error: error.message }, 500);
    }

    const result = await Promise.all(users.map(async (u) => {
      const profile: any = await kv.get(`user:${u.id}`) || {};
      return {
        id: u.id,
        name: u.user_metadata?.name || profile.name || u.email?.split("@")[0] || "Unknown",
        email: u.email || "",
        phone: u.user_metadata?.phone || profile.phone || "",
        donorType: u.user_metadata?.donorType || profile.donorType || "indian",
        country: u.user_metadata?.country || profile.country || "India",
        createdAt: u.created_at,
        active: profile.active !== false,
        isAdmin: isAdmin(u.email),
        lastSignIn: u.last_sign_in_at || null,
      };
    }));

    result.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    console.log(`[admin/users] Returning ${result.length} users`);
    return c.json({ users: result });
  } catch (e) {
    console.log("[admin/users] Error:", e);
    return c.json({ error: "Failed: " + e }, 500);
  }
});

// ─── Admin: Toggle user active status ────────────────────────────────────────
app.post("/make-server-a0af4170/admin/users/:id/toggle", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin access required" }, 401);
    const userId = c.req.param("id");
    const { active } = await c.req.json();
    const existing: any = await kv.get(`user:${userId}`) || {};
    const updated = { ...existing, id: userId, active: !!active };
    await kv.set(`user:${userId}`, updated);
    console.log(`[admin] Toggled user ${userId} active=${active}`);
    return c.json({ success: true, active: !!active });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ─── Admin: Migrate offline receipts to SRUBF-O/ series ──────────────────────
app.post("/make-server-a0af4170/admin/migrate-offline-receipts", async (c) => {
  try {
    const authUser = await verifyAdminUser(c);
    if (!authUser || !isAdmin(authUser.email)) return c.json({ error: "Admin access required" }, 401);

    const all = await kv.getByPrefix("donation:");
    const toMigrate = (all as any[])
      .filter((d: any) => {
        const isOffline = d.paymentMode === "Offline" || d.userId === "offline" || (!d.paymentId?.startsWith("pay_"));
        return isOffline && d.receiptNo?.startsWith("SRUBF/") && !d.receiptNo?.startsWith("SRUBF-O/");
      })
      .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    if (toMigrate.length === 0) return c.json({ success: true, migrated: 0 });

    const now = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;
    const offlineKey = `receipt_seq_offline:${fy}`;
    let counter = ((await kv.get(offlineKey)) as number | null) || 0;

    for (const d of toMigrate) {
      counter++;
      const newReceipt = `SRUBF-O/${fy}/${String(counter).padStart(6, "0")}`;
      await kv.set(`donation:${d.id}`, { ...d, receiptNo: newReceipt });
    }
    await kv.set(offlineKey, counter);
    console.log(`[migrate] Updated ${toMigrate.length} offline receipts to SRUBF-O series, counter=${counter}`);
    return c.json({ success: true, migrated: toMigrate.length, newCounter: counter });
  } catch (e: any) { return c.json({ error: String(e) }, 500); }
});

// ─── Admin: Fix offline receipt sequence (visible entries only) ───────────────
app.post("/make-server-a0af4170/admin/fix-offline-receipt-sequence", async (c) => {
  try {
    const authUser = await verifyAdminUser(c);
    if (!authUser || !isAdmin(authUser.email)) return c.json({ error: "Admin access required" }, 401);

    // June 20 2026 00:00 IST = June 19 2026 18:30 UTC
    const VISIBLE_CUTOFF = new Date("2026-06-19T18:30:00.000Z");
    const now = new Date();
    const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;

    const all = await kv.getByPrefix("donation:");
    const visibleOffline = (all as any[])
      .filter((d: any) => {
        const isOffline = d.paymentMode === "Offline" || d.userId === "offline" || (!d.paymentId?.startsWith("pay_"));
        return isOffline && new Date(d.createdAt) >= VISIBLE_CUTOFF;
      })
      .sort((a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    const offlineKey = `receipt_seq_offline:${fy}`;
    let counter = 0;
    for (const d of visibleOffline) {
      counter++;
      const newReceipt = `SRUBF-O/${fy}/${String(counter).padStart(6, "0")}`;
      await kv.set(`donation:${d.id}`, { ...d, receiptNo: newReceipt });
    }
    await kv.set(offlineKey, counter);
    console.log(`[fix-seq] Re-numbered ${counter} visible offline receipts from SRUBF-O/000001`);
    return c.json({ success: true, renumbered: counter });
  } catch (e: any) { return c.json({ error: String(e) }, 500); }
});

// ═══════════════ RAZORPAY ═════════════════════════════════════════════════════
app.post("/make-server-a0af4170/razorpay/create-order", async (c) => {
  try {
    const ip = c.req.header("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    const ratKey = `rate:order:${ip}`;
    const attempts = ((await kv.get(ratKey) as number | null) || 0);
    if (attempts >= 10) return c.json({ error: "Too many requests. Please try again later." }, 429);
    await kv.set(ratKey, attempts + 1);
    setTimeout(() => kv.set(ratKey, Math.max(0, attempts)).catch(() => {}), 3600_000);

    const body = await c.req.json();
    const { amount, currency = "INR", receipt: rec } = body;
    if (!amount || amount < 1) return c.json({ error: "Invalid amount" }, 400);
    const keyId = Deno.env.get("RAZORPAY_KEY_ID");
    const keySecret = Deno.env.get("RAZORPAY_KEY_SECRET");
    if (!keyId || !keySecret) {
      console.log("[razorpay] Keys missing — returning mock order");
      return c.json({ orderId: `order_MOCK${Date.now()}`, amount, currency, key: keyId || "rzp_test_mock" });
    }
    const credentials = btoa(`${keyId}:${keySecret}`);
    const res = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { "Authorization": `Basic ${credentials}`, "Content-Type": "application/json" },
      body: JSON.stringify({ amount: Math.round(amount * 100), currency, receipt: rec || `AKF-${Date.now()}` }),
    });
    const data = await res.json();
    if (!res.ok) return c.json({ error: data?.error?.description || "Razorpay order creation failed" }, 500);
    console.log("[razorpay] Order created:", data.id);

    // Store donor intent keyed by orderId so the webhook can reconstruct the full donation
    // if the browser closes before the client-side save fires.
    await kv.set(`donation-intent:${data.id}`, {
      userName:      body.userName      || "Anonymous",
      userEmail:     body.userEmail     || "",
      causeId:       body.causeId       || "general",
      causeName:     body.causeName     || "General Fund",
      frequency:     body.frequency     || "one-time",
      donorType:     body.donorType     || "indian",
      pan:           body.pan           || "",
      phone:         body.phone         || "",
      address:       body.address       || "",
      country:       body.country       || "India",
      certificate80G: !!body.certificate80G,
    }).catch(e => console.log("[razorpay] Failed to save donation intent:", e));

    return c.json({ orderId: data.id, amount: data.amount, currency: data.currency, key: keyId });
  } catch (e) { return c.json({ error: "Order creation failed: " + e }, 500); }
});

app.post("/make-server-a0af4170/razorpay/verify", async (c) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = await c.req.json();
    const keySecret = Deno.env.get("RAZORPAY_KEY_SECRET");
    if (!keySecret) return c.json({ verified: true });
    const body = razorpay_order_id + "|" + razorpay_payment_id;
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(keySecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
    const hexSignature = Array.from(new Uint8Array(signature)).map(b => b.toString(16).padStart(2, "0")).join("");
    const verified = hexSignature === razorpay_signature;
    console.log("[razorpay] Signature verified:", verified, razorpay_payment_id);
    return c.json({ verified });
  } catch (e) { console.log("[razorpay] Verify error:", e); return c.json({ verified: false }); }
});

// Records a captured Razorpay payment as a donation (idempotent) and emails the receipt.
// Shared by the webhook and the admin reconcile endpoint.
async function recordCapturedPayment(payment: any, awaitEmail = false) {
  const paymentId = payment.id;
  const orderId   = payment.order_id;
  const amountINR = Math.round(payment.amount / 100);

  const alreadyRecorded = await kv.get(`payment-recorded:${paymentId}`) as any;
  if (alreadyRecorded) return { duplicate: true, donationId: alreadyRecorded.donationId };

  const intent = (await kv.get(`donation-intent:${orderId}`)) as any || {};
  const donationId = `don-${crypto.randomUUID()}`;
  const receiptNo  = await getNextReceiptNo();
  const donation = {
    id:               donationId,
    userId:           "guest",
    userName:         intent.userName && intent.userName !== "Anonymous" ? intent.userName : (payment.email?.split("@")[0] || intent.userName || "Donor"),
    userEmail:        intent.userEmail  || payment.email || "",
    causeId:          intent.causeId    || "general",
    causeName:        intent.causeName  || "General Fund",
    amount:           amountINR,
    currency:         "INR",
    frequency:        intent.frequency  || "one-time",
    donorType:        intent.donorType  || "indian",
    pan:              intent.pan        || "",
    phone:            intent.phone      || payment.contact || "",
    address:          intent.address    || "",
    country:          intent.country    || "India",
    paymentId,
    razorpayOrderId:  orderId,
    status:           "success" as const,
    certificate80G:   !!intent.certificate80G,
    createdAt:        payment.created_at ? new Date(payment.created_at * 1000).toISOString() : new Date().toISOString(),
    receiptNo,
    paymentMode:      "Online",
    impactDescription: "",
  };

  await kv.set(`donation:${donationId}`, donation);
  await kv.set(`payment-recorded:${paymentId}`, { donationId, ts: Date.now() });
  await kv.del(`donation-intent:${orderId}`).catch(() => {});
  console.log(`[webhook] ✅ Donation saved: ${donationId} paymentId=${paymentId} amount=${amountINR}`);

  const recipients = [...NOTIFY_EMAILS];
  if (donation.userEmail && !NOTIFY_EMAILS.includes(donation.userEmail)) recipients.push(donation.userEmail);
  const cause80GEnabled = await getCause80GEnabled(donation.causeId);
  const send80G = cause80GEnabled && donation.certificate80G;
  const emailHTML = generateThankYouEmailHTML(donation, send80G);
  const subject = send80G
    ? `✅ Income Tax Deduction Certificate: ${receiptNo} | ${donation.userName} | ₹${amountINR.toLocaleString("en-IN")}`
    : `✅ Donation Receipt: ${receiptNo} | ${donation.userName} | ₹${amountINR.toLocaleString("en-IN")}`;
  const emailJob = generateCertificatePDFBytes(donation)
    .then(pdfBytes => {
      const fname = send80G
        ? `Income-Tax-Certificate-${receiptNo.replace(/\//g, "-")}.pdf`
        : `Donation-Receipt-${receiptNo.replace(/\//g, "-")}.pdf`;
      return sendEmail(subject, emailHTML, recipients, [{ filename: fname, content: uint8ToBase64(pdfBytes) }]);
    })
    .then(r => { console.log(`[webhook] email ok=${r.ok} via=${(r as any).via} ${r.reason || ""}`); return r; })
    .catch(e => { console.log("[webhook] email error:", e); return { ok: false, reason: String(e) } as any; });

  if (awaitEmail) {
    const email = await emailJob;
    return { duplicate: false, donation, email, recipients };
  }
  bg(emailJob);
  return { duplicate: false, donation };
}

// POST /razorpay/webhook — Server-side fallback: records donations that the
// browser failed to save (tab closed, network drop, crash after payment).
// Configure in Razorpay Dashboard → Webhooks → payment.captured event.
app.post("/make-server-a0af4170/razorpay/webhook", async (c) => {
  try {
    const rawBody = await c.req.text();

    // Webhook signature is mandatory — without a secret anyone could forge a payment.
    const webhookSecret = Deno.env.get("RAZORPAY_WEBHOOK_SECRET");
    if (!webhookSecret) {
      console.log("[webhook] RAZORPAY_WEBHOOK_SECRET not set — rejecting");
      return c.json({ error: "Webhook not configured" }, 503);
    }
    const signature = c.req.header("x-razorpay-signature") || "";
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(webhookSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
    const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
    if (hex !== signature) {
      console.log("[webhook] Invalid signature — rejected");
      return c.json({ error: "Invalid signature" }, 400);
    }

    const event = JSON.parse(rawBody);
    const eventType = event?.event;
    console.log("[webhook] Event received:", eventType);

    if (eventType === "payment.captured") {
      const payment = event?.payload?.payment?.entity;
      if (!payment) return c.json({ received: true });
      const r = await recordCapturedPayment(payment, false);
      if (r.duplicate) console.log("[webhook] Already recorded:", payment.id);
    }

    return c.json({ received: true });
  } catch (e) {
    console.log("[webhook] Error:", e);
    return c.json({ error: "Webhook processing failed" }, 500);
  }
});

// POST /razorpay/reconcile — recover a paid-but-unrecorded payment.
// Guarded by RECONCILE_TOKEN. Fetches the payment from Razorpay itself (never trusts the caller),
// records it if captured, and returns the email result synchronously.
app.post("/make-server-a0af4170/razorpay/reconcile", async (c) => {
  try {
    const expected = Deno.env.get("RECONCILE_TOKEN");
    const given = c.req.header("x-reconcile-token") || "";
    if (!expected || given.length !== expected.length || given !== expected) return c.json({ error: "Forbidden" }, 403);

    const { paymentId } = await c.req.json();
    if (!paymentId || !/^pay_[A-Za-z0-9]+$/.test(paymentId)) return c.json({ error: "paymentId required" }, 400);
    const keyId = Deno.env.get("RAZORPAY_KEY_ID"), keySecret = Deno.env.get("RAZORPAY_KEY_SECRET");
    if (!keyId || !keySecret) return c.json({ error: "Razorpay keys missing" }, 500);

    const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
      headers: { Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}` },
    });
    const payment = await res.json();
    if (!res.ok) return c.json({ error: payment?.error?.description || "Razorpay lookup failed" }, 502);
    if (payment.status !== "captured") return c.json({ error: `Payment status is "${payment.status}", not captured`, status: payment.status }, 409);

    const r: any = await recordCapturedPayment(payment, true);
    return c.json({
      success: true, duplicate: r.duplicate, donationId: r.donationId || r.donation?.id,
      receiptNo: r.donation?.receiptNo, amount: r.donation?.amount, donorEmail: r.donation?.userEmail,
      email: r.email, recipients: r.recipients,
    });
  } catch (e) {
    console.log("[reconcile] Error:", e);
    return c.json({ error: String(e) }, 500);
  }
});

// ═══════════════ DONATIONS ════════════════════════════════════════════════════

// POST /donations — Save a successful donation
app.post("/make-server-a0af4170/donations", async (c) => {
  try {
    // Best-effort auth: Supabase verify + local JWT fallback
    const authUser = resolveAuthUser(c);
    const body = await c.req.json();

    const amount = Number(body.amount);
    if (!amount || amount < 1) return c.json({ error: "Invalid amount" }, 400);

    // Verify Razorpay signature server-side for real (non-mock) payments
    const orderId = body.razorpayOrderId || body.razorpay_order_id || null;
    const paymentId = body.paymentId || body.razorpay_payment_id || null;
    const signature = body.razorpay_signature || null;

    // Idempotency: if the webhook already recorded this payment, return the existing donation
    if (paymentId && !String(paymentId).startsWith("pay_MOCK") && !String(paymentId).startsWith("PAY-")) {
      const alreadyRecorded = await kv.get(`payment-recorded:${paymentId}`) as any;
      if (alreadyRecorded?.donationId) {
        console.log(`[donations] Already recorded by webhook: ${paymentId}`);
        const existing = await kv.get(`donation:${alreadyRecorded.donationId}`);
        return c.json({ success: true, donation: existing });
      }
    }

    if (orderId && paymentId && !String(orderId).startsWith("order_MOCK")) {
      try {
        const keySecret = Deno.env.get("RAZORPAY_KEY_SECRET");
        const keyId = Deno.env.get("RAZORPAY_KEY_ID");
        if (!signature && keySecret && keyId) {
          // No signature from the browser (older client / lost field): verify directly with Razorpay.
          const pr = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
            headers: { Authorization: `Basic ${btoa(`${keyId}:${keySecret}`)}` },
          });
          const pay = await pr.json();
          const okPay = pr.ok && pay.order_id === orderId && (pay.status === "captured" || pay.status === "authorized")
            && Math.round(pay.amount / 100) === amount;
          if (!okPay) {
            console.log("[donations] Razorpay lookup rejected payment:", paymentId, pay?.status, pay?.order_id);
            return c.json({ error: "Payment verification failed" }, 400);
          }
          console.log("[donations] Verified via Razorpay API (no signature supplied):", paymentId);
        } else if (!signature) {
          console.log("[donations] Missing signature for real order:", orderId);
          return c.json({ error: "Payment signature required" }, 400);
        } else if (keySecret) {
          const enc = new TextEncoder();
          const key = await crypto.subtle.importKey("raw", enc.encode(keySecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
          const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${orderId}|${paymentId}`));
          const hex = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
          if (hex !== signature) {
            console.log("[donations] Signature mismatch for:", paymentId);
            return c.json({ error: "Payment verification failed" }, 400);
          }
        }
      } catch (verifyErr) {
        console.log("[donations] Signature verify error:", verifyErr);
        return c.json({ error: "Payment verification failed" }, 400);
      }
    }

    const donation = {
      id:              `don-${crypto.randomUUID()}`,       // always server-generated
      userId:          authUser?.id         || body.userId || "guest",
      userName:        body.userName        || "Anonymous",
      userEmail:       authUser?.email      || body.userEmail || "",
      causeId:         body.causeId         || "general",
      causeName:       body.causeName       || "General Fund",
      amount,
      currency:        "INR",                               // always INR for online
      frequency:       body.frequency       || "one-time",
      donorType:       body.donorType       || "indian",
      pan:             body.pan             || "",
      paymentId:       paymentId            || payId(),
      razorpayOrderId: orderId,
      status:          "success" as const,                  // always server-set
      certificate80G:  body.certificate80G  || false,
      createdAt:       new Date().toISOString(),            // always server-generated
      receiptNo:       await getNextReceiptNo(),
      paymentMode:     "Online",
      impactDescription: body.impactDescription || "",
      phone:           body.phone           || "",
      address:         body.address         || "",
      country:         body.country         || "India",
    };

    // 1. Save donation to KV
    await kv.set(`donation:${donation.id}`, donation);
    // Mark payment as recorded so the webhook skips it if it arrives later
    if (paymentId) await kv.set(`payment-recorded:${paymentId}`, { donationId: donation.id, ts: Date.now() }).catch(() => {});
    // Clean up the intent (no longer needed)
    if (orderId) await kv.del(`donation-intent:${orderId}`).catch(() => {});
    console.log(`[donations] ✅ Saved: id=${donation.id} userId=${donation.userId} email=${donation.userEmail} amount=${donation.amount} status=${donation.status}`);

    // 2. Index by userId
    if (donation.userId && donation.userId !== "guest") {
      await kv.set(`udonate:${donation.userId}:${donation.id}`, { donationId: donation.id });
    }

    // 3. Send emails based on cause's 80G setting (non-blocking)
    const recipients = [...NOTIFY_EMAILS];
    if (donation.userEmail && !NOTIFY_EMAILS.includes(donation.userEmail)) {
      recipients.push(donation.userEmail);
    }

    if (donation.status === "success") {
      // Check if this cause has 80G enabled AND donor requested 80G
      const cause80GEnabled = await getCause80GEnabled(donation.causeId);
      const donorWants80G = donation.certificate80G;
      const send80G = cause80GEnabled && donorWants80G;

      console.log(`[donations] email decision: cause80G=${cause80GEnabled} donorWants80G=${donorWants80G} send80G=${send80G}`);

      if (send80G) {
        const emailHTML = generateThankYouEmailHTML(donation, true);
        const subject = `✅ Income Tax Deduction Certificate: ${donation.receiptNo} | ${donation.userName} | ₹${donation.amount.toLocaleString("en-IN")}`;
        bg(generateCertificatePDFBytes(donation)
          .then(pdfBytes => {
            const attachments = [{ filename: `Income-Tax-Certificate-${donation.receiptNo.replace(/\//g, "-")}.pdf`, content: uint8ToBase64(pdfBytes) }];
            return sendEmail(subject, emailHTML, recipients, attachments);
          })
          .then(r => console.log(`[donations] certificate email ok=${r.ok} via=${r.via} ${r.reason || ""} to=${recipients.join(",")}`))
          .catch(e => console.log("[donations] certificate email error:", e)));
      } else {
        const emailHTML = generateThankYouEmailHTML(donation, false);
        const subject = `✅ Donation Receipt: ${donation.receiptNo} | ${donation.userName} | ₹${donation.amount.toLocaleString("en-IN")}`;
        bg(generateCertificatePDFBytes(donation)
          .then(pdfBytes => {
            const attachments = [{ filename: `Donation-Receipt-${donation.receiptNo.replace(/\//g, "-")}.pdf`, content: uint8ToBase64(pdfBytes) }];
            return sendEmail(subject, emailHTML, recipients, attachments);
          })
          .then(r => console.log(`[donations] receipt email ok=${r.ok} via=${r.via} ${r.reason || ""}`))
          .catch(e => console.log("[donations] receipt email error:", e)));
      }
    } else {
      // Failed payment notification
      sendEmail(
        `❌ Payment Failed — ${donation.userName} | ₹${donation.amount.toLocaleString("en-IN")}`,
        donationFailedHtml(donation),
        NOTIFY_EMAILS,
      ).catch(e => console.log("[donations] Failed payment email error:", e));
    }

    return c.json({ success: true, donation });
  } catch (e) {
    console.log("[donations] POST error:", e);
    return c.json({ error: "Failed to save donation: " + e }, 500);
  }
});

// POST /donations/failed — Record a failed payment attempt
app.post("/make-server-a0af4170/donations/failed", async (c) => {
  try {
    const body = await c.req.json();
    const authUser = resolveAuthUser(c);

    const donation = {
      id:          `don-fail-${Date.now()}`,
      userId:      authUser?.id    || body.userId || "guest",
      userName:    body.userName   || "Unknown",
      userEmail:   authUser?.email || body.userEmail || "",
      causeId:     body.causeId   || "general",
      causeName:   body.causeName || "General Fund",
      amount:      Number(body.amount) || 0,
      currency:    "INR",
      frequency:   body.frequency || "one-time",
      donorType:   body.donorType || "indian",
      pan:         body.pan || "",
      paymentId:   body.paymentId || "FAILED",
      status:      "failed" as const,
      certificate80G: false,
      createdAt:   new Date().toISOString(),
      receiptNo:   `FAIL-${Date.now()}`,
      errorDescription: body.errorDescription || "Payment failed",
      phone: body.phone || "",
      address: body.address || "",
      country: body.country || "India",
    };

    await kv.set(`donation:${donation.id}`, donation);
    if (donation.userId !== "guest") {
      await kv.set(`udonate:${donation.userId}:${donation.id}`, { donationId: donation.id });
    }
    console.log(`[donations/failed] Recorded: userId=${donation.userId} amount=${donation.amount}`);

    sendEmail(
      `❌ Payment Failed — ${donation.userName} | ₹${donation.amount.toLocaleString("en-IN")}`,
      donationFailedHtml(donation),
      NOTIFY_EMAILS,
    ).catch(e => console.log("[donations/failed] Email error:", e));

    return c.json({ success: true, donation });
  } catch (e) {
    return c.json({ error: "Failed: " + e }, 500);
  }
});

// GET /donations — Admin: all donations
app.get("/make-server-a0af4170/donations", async (c) => {
  try {
    const authUser = await verifyAdminUser(c);
    if (!authUser || !isAdmin(authUser.email)) return c.json({ error: "Admin access required" }, 401);
    const donations = await kv.getByPrefix("donation:");
    const valid = (donations || []).filter(Boolean).sort((a: any, b: any) =>
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    console.log(`[donations] Admin fetched ${valid.length} donations`);
    return c.json({ donations: valid });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// GET /donations/mine — Donor: their own donations
app.get("/make-server-a0af4170/donations/mine", async (c) => {
  try {
    // Use best-effort auth: Supabase verify first, then local JWT decode as fallback
    const authUser = resolveAuthUser(c);
    if (!authUser) {
      console.log("[donations/mine] Unauthorized: no valid auth user");
      return c.json({ error: "Unauthorized" }, 401);
    }

    const all = await kv.getByPrefix("donation:");
    const mine = (all || []).filter((d: any) =>
      d && (d.userId === authUser.id || d.userEmail === authUser.email)
    ).sort((a: any, b: any) =>
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    console.log(`[donations/mine] user=${authUser.id} email=${authUser.email} found=${mine.length}`);
    return c.json({ donations: mine });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// POST /donations/offline — Admin: record an offline payment (cash/bank/UPI/cheque)
app.post("/make-server-a0af4170/donations/offline", async (c) => {
  try {
    const authUser = await verifyAdminUser(c);
    if (!authUser || !isAdmin(authUser.email)) return c.json({ error: "Admin access required" }, 401);
    const body = await c.req.json();
    if (!body.userName || !body.amount) return c.json({ error: "Donor name and amount are required" }, 400);

    const receiptNo = await getNextOfflineReceiptNo();
    const now = body.paymentDate ? new Date(body.paymentDate).toISOString() : new Date().toISOString();
    const paymentMethodMap: Record<string, string> = {
      cash: "CASH",
      neft: "NEFT / RTGS / IMPS",
      upi: "UPI (Offline)",
      cheque: "CHEQUE",
    };
    const txnType = paymentMethodMap[body.paymentMethod] || "OFFLINE";

    const donation = {
      id:              `don-offline-${Date.now()}`,
      userId:          "offline",
      userName:        body.userName,
      userEmail:       body.userEmail || "",
      causeId:         body.causeId  || "general",
      causeName:       body.causeName || "General Fund",
      amount:          Number(body.amount),
      currency:        "INR",
      frequency:       "one-time",
      donorType:       "indian",
      pan:             body.pan || "",
      phone:           body.phone || "",
      address:         body.address || "",
      country:         "India",
      paymentId:       body.referenceNo || `OFFLINE-${Date.now()}`,
      razorpayOrderId: null,
      status:          "success",
      certificate80G:  !!body.certificate80G,
      createdAt:       now,
      receiptNo,
      impactDescription: "Your donation will help bring real learning, support, and opportunity closer to a child, a classroom, or a school.",
      paymentMethod:   txnType,
      paymentMode:     "Offline",
      recordedBy:      authUser.email,
    };

    await kv.set(`donation:${donation.id}`, donation);
    console.log(`[donations/offline] Recorded: receiptNo=${receiptNo} amount=${donation.amount} by=${authUser.email}`);

    // Send receipt email to donor if email provided
    if (donation.userEmail) {
      const cause80GEnabled = await getCause80GEnabled(donation.causeId);
      const send80G = cause80GEnabled && donation.certificate80G;
      const recipients = [...NOTIFY_EMAILS, donation.userEmail];
      if (send80G) {
        const html = generateThankYouEmailHTML(donation, true);
        const offlineSubject = `✅ Income Tax Deduction Certificate: ${receiptNo} | ${donation.userName} | ₹${donation.amount.toLocaleString("en-IN")}`;
        generateCertificatePDFBytes(donation)
          .then(pdfBytes => {
            const attachments = [{ filename: `Income-Tax-Certificate-${receiptNo.replace(/\//g, "-")}.pdf`, content: uint8ToBase64(pdfBytes) }];
            return sendEmail(offlineSubject, html, recipients, attachments);
          })
          .catch(() => sendEmail(offlineSubject, html, recipients));
      } else {
        const html = generateThankYouEmailHTML(donation, false);
        const offlineSubject = `✅ Donation Receipt: ${receiptNo} | ${donation.userName} | ₹${donation.amount.toLocaleString("en-IN")}`;
        generateCertificatePDFBytes(donation)
          .then(pdfBytes => {
            const attachments = [{ filename: `Donation-Receipt-${receiptNo.replace(/\//g, "-")}.pdf`, content: uint8ToBase64(pdfBytes) }];
            return sendEmail(offlineSubject, html, recipients, attachments);
          })
          .catch(() => sendEmail(offlineSubject, html, recipients));
      }
    }

    return c.json({ success: true, donation });
  } catch (e) {
    console.log("[donations/offline] Error:", e);
    return c.json({ error: "Failed: " + e }, 500);
  }
});

// POST /donations/:id/resend-email — Admin resend receipt (respects cause 80G setting)
app.post("/make-server-a0af4170/donations/:id/resend-email", async (c) => {
  try {
    const authUser = await verifyAdminUser(c);
    if (!authUser || !isAdmin(authUser.email)) return c.json({ error: "Admin access required" }, 401);

    const donation = await kv.get(`donation:${c.req.param("id")}`) as any;
    if (!donation) return c.json({ error: "Donation not found" }, 404);

    const cause80GEnabled = await getCause80GEnabled(donation.causeId);
    const use80G = cause80GEnabled && donation.certificate80G;

    const emailHTML = generateThankYouEmailHTML(donation, use80G);

    const subject = use80G
      ? `[Resent] ✅ Income Tax Deduction Certificate: ${donation.receiptNo} | ${donation.userName} | ₹${(donation.amount || 0).toLocaleString("en-IN")}`
      : `[Resent] ✅ Donation Receipt: ${donation.receiptNo} | ${donation.userName} | ₹${(donation.amount || 0).toLocaleString("en-IN")}`;

    const recipients = [...NOTIFY_EMAILS];
    if (donation.userEmail && !NOTIFY_EMAILS.includes(donation.userEmail)) {
      recipients.push(donation.userEmail);
    }

    const pdfBytes = await generateCertificatePDFBytes(donation);
    const pdfFilename = use80G
      ? `Income-Tax-Certificate-${(donation.receiptNo || "").replace(/\//g, "-")}.pdf`
      : `Donation-Receipt-${(donation.receiptNo || "").replace(/\//g, "-")}.pdf`;
    const attachments = [{ filename: pdfFilename, content: uint8ToBase64(pdfBytes) }];
    const result = await sendEmail(subject, emailHTML, recipients, attachments);
    console.log(`[resend-email] ok=${result.ok} use80G=${use80G} to=${recipients.join(",")}`);
    return c.json({ success: true, sentTo: recipients.join(", "), use80G, emailResult: result });
  } catch (e) {
    console.log("[resend-email] Error:", e);
    return c.json({ error: "Failed: " + e }, 500);
  }
});

// POST /generate-certificate — generate PDF certificate bytes for a donation (auth required)
app.post("/make-server-a0af4170/generate-certificate", async (c) => {
  try {
    const authUser = resolveAuthUser(c);
    if (!authUser) return c.json({ error: "Unauthorized" }, 401);
    const donation = await c.req.json();
    if (!donation?.receiptNo || !donation?.userName || donation?.amount == null) {
      return c.json({ error: "Invalid donation data" }, 400);
    }
    const pdfBytes = await generateCertificatePDFBytes(donation);
    return c.json({ pdf: uint8ToBase64(pdfBytes) });
  } catch (e) {
    console.log("[generate-certificate] Error:", e);
    return c.json({ error: "Failed to generate certificate: " + e }, 500);
  }
});

// PUT /donations/:id — Admin: edit a donation record
app.put("/make-server-a0af4170/donations/:id", async (c) => {
  try {
    const authUser = await verifyAdminUser(c);
    if (!authUser || !isAdmin(authUser.email)) return c.json({ error: "Admin access required" }, 401);
    const id = c.req.param("id");
    const existing = await kv.get(`donation:${id}`) as any;
    if (!existing) return c.json({ error: "Donation not found" }, 404);
    const body = await c.req.json();
    const updated = {
      ...existing,
      // Only allow editing safe fields
      userName:       body.userName       ?? existing.userName,
      userEmail:      body.userEmail      ?? existing.userEmail,
      amount:         body.amount !== undefined ? Number(body.amount) : existing.amount,
      causeId:        body.causeId        ?? existing.causeId,
      causeName:      body.causeName      ?? existing.causeName,
      status:         body.status         ?? existing.status,
      donorType:      body.donorType      ?? existing.donorType,
      certificate80G: body.certificate80G ?? existing.certificate80G,
      pan:            body.pan            ?? existing.pan,
      phone:          body.phone          ?? existing.phone,
      frequency:      body.frequency      ?? existing.frequency,
      notes:          body.notes          ?? existing.notes,
      updatedAt:      new Date().toISOString(),
      updatedBy:      authUser.email,
    };
    await kv.set(`donation:${id}`, updated);
    console.log(`[donations] Admin edited: ${id} by ${authUser.email}`);
    return c.json({ success: true, donation: updated });
  } catch (e) {
    console.log("[donations] PUT error:", e);
    return c.json({ error: "Failed: " + e }, 500);
  }
});

// ═══════════════ LMS PUBLIC ═══════════════════════════════════════════════════
app.get("/make-server-a0af4170/lms/courses", async (c) => {
  try {
    const index = (await kv.get("courses_index") as string[] | null) || [];
    const courses = await kv.mget(index.map(id => `course:${id}`));
    const safe = (courses || []).filter(Boolean).map((c: any) => ({
      ...c,
      lessons: (c.lessons || []).map((l: any) => ({ ...l })),
      quiz: { id: c.quiz?.id, title: c.quiz?.title, questionCount: c.quiz?.questions?.length, passingScore: c.quiz?.passingScore },
    }));
    return cachedJson(c, { courses: safe }, 300);
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.get("/make-server-a0af4170/lms/courses/:id", async (c) => {
  try {
    const course = await kv.get(`course:${c.req.param("id")}`) as any;
    if (!course) return c.json({ error: "Not found" }, 404);
    const safe = {
      ...course,
      quiz: { ...course.quiz, questions: (course.quiz?.questions || []).map((q: any) => ({ id: q.id, question: q.question, options: q.options })) },
    };
    return cachedJson(c, { course: safe }, 300);
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ═══════════════ LMS ADMIN ════════════════════════════════════════════════════
app.get("/make-server-a0af4170/lms/admin/courses/:id", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin only" }, 401);
    const course = await kv.get(`course:${c.req.param("id")}`);
    if (!course) return c.json({ error: "Not found" }, 404);
    return c.json({ course });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.post("/make-server-a0af4170/lms/admin/courses", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin only" }, 401);
    const body = await c.req.json();
    const id = body.id || `course-${Date.now()}`;
    const course = { ...body, id, enrolledCount: body.enrolledCount || 0, rating: body.rating || 5.0 };
    await kv.set(`course:${id}`, course);
    const index = (await kv.get("courses_index") as string[] | null) || [];
    if (!index.includes(id)) await kv.set("courses_index", [...index, id]);
    return c.json({ success: true, course });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.put("/make-server-a0af4170/lms/admin/courses/:id", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin only" }, 401);
    const id = c.req.param("id");
    const existing = await kv.get(`course:${id}`) as any;
    if (!existing) return c.json({ error: "Not found" }, 404);
    const updated = { ...existing, ...await c.req.json(), id };
    await kv.set(`course:${id}`, updated);
    return c.json({ success: true, course: updated });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.delete("/make-server-a0af4170/lms/admin/courses/:id", async (c) => {
  try {
    const user = await verifyAdminUser(c);
    if (!user || !isAdmin(user.email)) return c.json({ error: "Admin only" }, 401);
    const id = c.req.param("id");
    await kv.del(`course:${id}`);
    const index = (await kv.get("courses_index") as string[] | null) || [];
    await kv.set("courses_index", index.filter(i => i !== id));
    return c.json({ success: true });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ═══════════════ LMS USER ════════════════════════════════════════════════════
app.post("/make-server-a0af4170/lms/enroll", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Please log in to enroll." }, 401);
    const { courseId } = await c.req.json();
    if (!courseId) return c.json({ error: "courseId is required" }, 400);
    const existing = await kv.get(`enrollment:${user.id}:${courseId}`);
    if (existing) return c.json({ enrollment: existing, alreadyEnrolled: true });
    const enrollment = { userId: user.id, courseId, enrolledAt: new Date().toISOString(), completedLessons: [], quizScore: null, certificateIssued: false };
    await kv.set(`enrollment:${user.id}:${courseId}`, enrollment);
    const course = await kv.get(`course:${courseId}`) as any;
    if (course) await kv.set(`course:${courseId}`, { ...course, enrolledCount: (course.enrolledCount || 0) + 1 });
    return c.json({ enrollment, alreadyEnrolled: false });
  } catch (e) { return c.json({ error: "Enroll failed: " + e }, 500); }
});

app.get("/make-server-a0af4170/lms/enrollments", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const enrollments = await kv.getByPrefix(`enrollment:${user.id}:`);
    const enriched = await Promise.all(
      (enrollments || []).filter(Boolean).map(async (e: any) => {
        const course = await kv.get(`course:${e.courseId}`) as any;
        return { ...e, courseTitle: course?.title, courseThumbnail: course?.thumbnail, courseCategory: course?.category, courseLessonCount: course?.lessons?.length || 0 };
      })
    );
    return c.json({ enrollments: enriched });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.get("/make-server-a0af4170/lms/enrollment/:courseId", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const enrollment = await kv.get(`enrollment:${user.id}:${c.req.param("courseId")}`);
    return c.json({ enrollment: enrollment || null });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.post("/make-server-a0af4170/lms/progress", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const { courseId, lessonId, completed } = await c.req.json();
    const enrollment = await kv.get(`enrollment:${user.id}:${courseId}`) as any;
    if (!enrollment) return c.json({ error: "Not enrolled" }, 400);
    let cl: string[] = enrollment.completedLessons || [];
    if (completed && !cl.includes(lessonId)) cl = [...cl, lessonId];
    const updated = { ...enrollment, completedLessons: cl, lastLessonId: lessonId };
    await kv.set(`enrollment:${user.id}:${courseId}`, updated);
    return c.json({ enrollment: updated });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.post("/make-server-a0af4170/lms/quiz/submit", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const { courseId, answers } = await c.req.json();
    const course = await kv.get(`course:${courseId}`) as any;
    if (!course?.quiz) return c.json({ error: "Quiz not found" }, 404);
    let correct = 0;
    const results = course.quiz.questions.map((q: any, i: number) => {
      const ok = answers[i] === q.correctIndex; if (ok) correct++;
      return { questionId: q.id, selected: answers[i], correct: ok, correctIndex: q.correctIndex, explanation: q.explanation };
    });
    const score = Math.round((correct / course.quiz.questions.length) * 100);
    const passed = score >= course.quiz.passingScore;
    const existing = await kv.get(`quiz:${user.id}:${courseId}`) as any;
    const result = { userId: user.id, courseId, score, passed, results, submittedAt: new Date().toISOString(), attempts: (existing?.attempts || 0) + 1 };
    await kv.set(`quiz:${user.id}:${courseId}`, result);
    const enrollment = await kv.get(`enrollment:${user.id}:${courseId}`) as any;
    if (enrollment) await kv.set(`enrollment:${user.id}:${courseId}`, { ...enrollment, quizScore: score, quizPassed: passed, certificateIssued: passed });
    let certificate = null;
    if (passed) {
      certificate = { id: `CERT-AKF-${Date.now()}`, userId: user.id, courseId, courseName: course.title, instructorName: course.instructor, recipientName: user.user_metadata?.name || user.email?.split("@")[0] || "Learner", score, issuedAt: new Date().toISOString() };
      await kv.set(`certificate:${user.id}:${courseId}`, certificate);
    }
    return c.json({ result, certificate });
  } catch (e) { return c.json({ error: "Quiz failed: " + e }, 500); }
});

app.get("/make-server-a0af4170/lms/certificate/:courseId", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const certificate = await kv.get(`certificate:${user.id}:${c.req.param("courseId")}`);
    if (!certificate) return c.json({ error: "Certificate not found. Pass the quiz first." }, 404);
    return c.json({ certificate });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

app.get("/make-server-a0af4170/lms/certificates", async (c) => {
  try {
    const user = getAuthUser(extractUserJWT(c));
    if (!user) return c.json({ error: "Unauthorized" }, 401);
    const certs = await kv.getByPrefix(`certificate:${user.id}:`);
    return c.json({ certificates: (certs || []).filter(Boolean) });
  } catch (e) { return c.json({ error: "Failed: " + e }, 500); }
});

// ─── Contact Form Notification ───────────────────────────────────────────────
app.post("/make-server-a0af4170/contact", async (c) => {
  try {
    const { name, email, phone, city, role, message } = await c.req.json();
    const html = `
      <h2 style="color:#1a1a1a">📬 New Contact Form Submission</h2>
      <table style="border-collapse:collapse;width:100%;font-family:sans-serif;font-size:14px">
        <tr><td style="padding:8px;font-weight:600;color:#555">Name</td><td style="padding:8px">${esc(name || "—")}</td></tr>
        <tr style="background:#f9f9f9"><td style="padding:8px;font-weight:600;color:#555">Email</td><td style="padding:8px">${esc(email || "—")}</td></tr>
        <tr><td style="padding:8px;font-weight:600;color:#555">Phone</td><td style="padding:8px">${esc(phone || "—")}</td></tr>
        <tr style="background:#f9f9f9"><td style="padding:8px;font-weight:600;color:#555">City</td><td style="padding:8px">${esc(city || "—")}</td></tr>
        <tr><td style="padding:8px;font-weight:600;color:#555">Role</td><td style="padding:8px">${esc(role || "—")}</td></tr>
        <tr style="background:#f9f9f9"><td style="padding:8px;font-weight:600;color:#555">Message</td><td style="padding:8px">${esc(message || "—")}</td></tr>
      </table>`;
    await sendEmail(`📬 Contact Form: ${name} (${email})`, html, NOTIFY_EMAILS);
    return c.json({ success: true });
  } catch (e) {
    return c.json({ error: "Failed: " + e }, 500);
  }
});

Deno.serve(app.fetch);
