// Copyright 2026 Bitwise Media Group Ltd
// SPDX-License-Identifier: MIT

// Backend for the landing-page "Notify me" signup form (overrides/home.html).
//
// Double opt-in waitlist: POST /subscribe verifies a Cloudflare Turnstile token,
// records a pending subscriber in D1, and emails a single-use magic link. The
// recipient clicks GET /verify?token=… to confirm, which flips them to
// "confirmed" and redirects back to the site. Nothing here is the marketing
// list itself — only confirmed rows count as real interest.
//
// Bindings (see wrangler.toml): DB (D1), SUBSCRIBE_LIMITER (rate limit, optional
// locally). Secrets (wrangler secret put): TURNSTILE_SECRET, RESEND_API_KEY.

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const RESEND_API_URL = "https://api.resend.com/emails";

const RESEND_THROTTLE_SECONDS = 60; // min gap between magic-link emails
const RESEND_MAX_SENDS = 5; // open-relay guard: cap emails per address

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method;

    if (method === "OPTIONS" && pathname === "/subscribe") {
      return handleOptions(request, env);
    }
    if (method === "POST" && pathname === "/subscribe") {
      return handleSubscribe(request, env);
    }
    if (method === "GET" && pathname === "/verify") {
      return handleVerify(request, env);
    }
    if (method === "GET" && pathname === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

// --- /subscribe -----------------------------------------------------------

async function handleSubscribe(request, env) {
  const origin = request.headers.get("Origin");
  // Browsers always send Origin; reject cross-site browser calls. Tools (curl,
  // tests) send no Origin and are allowed through to the real defenses below.
  if (origin && origin !== env.ALLOWED_ORIGIN) {
    return json({ ok: false, error: "forbidden" }, 403, request, env);
  }

  const ip = request.headers.get("CF-Connecting-IP") || "";

  if (env.SUBSCRIBE_LIMITER) {
    const { success } = await env.SUBSCRIBE_LIMITER.limit({
      key: ip || "anon",
    });
    if (!success) {
      return json({ ok: false, error: "rate_limited" }, 429, request, env);
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "invalid_email" }, 400, request, env);
  }

  const ok = await verifyTurnstile(body && body.turnstileToken, ip, env);
  if (!ok) {
    return json({ ok: false, error: "captcha_failed" }, 403, request, env);
  }

  const email = normalizeEmail(body && body.email);
  if (!isValidEmail(email)) {
    return json({ ok: false, error: "invalid_email" }, 400, request, env);
  }

  try {
    await upsertAndMaybeSend(env, email, new URL(request.url).origin);
  } catch (err) {
    console.error("subscribe failed", err);
    return json({ ok: false, error: "server_error" }, 500, request, env);
  }

  // Identical response for new / pending / already-confirmed — no enumeration.
  return json(
    {
      ok: true,
      status: "pending",
      message: "Check your inbox to confirm.",
    },
    200,
    request,
    env,
  );
}

// Insert or update the subscriber and, when appropriate, send a fresh magic
// link. Throttled and capped so the endpoint can't be used to flood an inbox.
async function upsertAndMaybeSend(env, email, workerOrigin) {
  const now = nowSeconds();
  const existing = await env.DB.prepare(
    "SELECT id, status, last_sent_at, send_count FROM subscribers WHERE email = ?",
  )
    .bind(email)
    .first();

  if (existing && existing.status === "confirmed") {
    return; // already a real subscriber — never re-send.
  }

  let subscriberId;
  if (!existing) {
    // last_sent_at stays NULL until the email actually sends (below), so a
    // failed send doesn't throttle the next attempt.
    const res = await env.DB.prepare(
      "INSERT INTO subscribers (email, status, source, created_at, send_count) " +
        "VALUES (?, 'pending', 'home', ?, 0)",
    )
      .bind(email, now)
      .run();
    subscriberId = res.meta.last_row_id;
  } else {
    subscriberId = existing.id;
    const sinceLast = now - (existing.last_sent_at || 0);
    if (sinceLast < RESEND_THROTTLE_SECONDS) return; // too soon, stay silent
    if ((existing.send_count || 0) >= RESEND_MAX_SENDS) return; // capped
  }

  const { token, tokenHash } = await generateToken();
  const expiresAt = now + parseInt(env.TOKEN_TTL_SECONDS || "86400", 10);
  await env.DB.prepare(
    "INSERT INTO verification_tokens (token_hash, subscriber_id, created_at, expires_at) " +
      "VALUES (?, ?, ?, ?)",
  )
    .bind(tokenHash, subscriberId, now, expiresAt)
    .run();

  const verifyUrl = `${workerOrigin}/verify?token=${encodeURIComponent(token)}`;
  await sendVerificationEmail(env, email, verifyUrl);

  await env.DB.prepare(
    "UPDATE subscribers SET last_sent_at = ?, send_count = send_count + 1 WHERE id = ?",
  )
    .bind(now, subscriberId)
    .run();
}

// --- /verify --------------------------------------------------------------

async function handleVerify(request, env) {
  const token = new URL(request.url).searchParams.get("token");
  if (!token) return redirectToSite(env, "invalid");

  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT subscriber_id, expires_at, used_at FROM verification_tokens WHERE token_hash = ?",
  )
    .bind(tokenHash)
    .first();

  if (!row) return redirectToSite(env, "invalid");
  if (row.used_at) return redirectToSite(env, "already");
  if (row.expires_at < nowSeconds()) return redirectToSite(env, "expired");

  const now = nowSeconds();
  // Single transaction: burn the token and confirm the subscriber together.
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE verification_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL",
    ).bind(now, tokenHash),
    env.DB.prepare(
      "UPDATE subscribers SET status = 'confirmed', confirmed_at = ? WHERE id = ?",
    ).bind(now, row.subscriber_id),
  ]);

  return redirectToSite(env, "1");
}

// --- helpers --------------------------------------------------------------

async function verifyTurnstile(token, ip, env) {
  if (!token) return false;
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: form,
    });
    const data = await res.json();
    return data.success === true;
  } catch (err) {
    console.error("turnstile verify failed", err);
    return false;
  }
}

async function sendVerificationEmail(env, email, verifyUrl) {
  if (env.EMAIL_PROVIDER === "resend") {
    return sendViaResend(env, email, verifyUrl);
  }
  if (env.EMAIL_PROVIDER === "console") {
    // Local dev only (set via worker/.dev.vars): no email service. Log the magic
    // link so the verify flow can be exercised by opening it manually. Production
    // sets EMAIL_PROVIDER=resend in wrangler.toml — never "console".
    console.log(`[console email] verify link for ${email}: ${verifyUrl}`);
    return;
  }
  throw new Error(`unknown EMAIL_PROVIDER: ${env.EMAIL_PROVIDER}`);
}

async function sendViaResend(env, to, verifyUrl) {
  const res = await fetch(RESEND_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.FROM_EMAIL,
      to: [to],
      subject: "Confirm your spot on the BitWise list",
      text: emailText(verifyUrl),
      html: emailHtml(verifyUrl),
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`resend ${res.status}: ${detail}`);
  }
}

function emailText(verifyUrl) {
  return [
    "Thanks for signing up to hear when we launch.",
    "",
    "Confirm your email by opening this link:",
    verifyUrl,
    "",
    "If you didn't request this, you can ignore this email — nothing happens",
    "until you click the link.",
  ].join("\n");
}

function emailHtml(verifyUrl) {
  return `<!doctype html>
<html>
  <body style="font-family: system-ui, sans-serif; line-height: 1.5; color: #1c1711;">
    <p>Thanks for signing up to hear when we launch.</p>
    <p>
      <a href="${verifyUrl}" style="display: inline-block; padding: 12px 22px; background: #d96c36; color: #fff; border-radius: 10px; text-decoration: none; font-weight: 600;">
        Confirm my email
      </a>
    </p>
    <p style="color: #6a5840; font-size: 14px;">
      Or paste this link into your browser:<br />
      <a href="${verifyUrl}">${verifyUrl}</a>
    </p>
    <p style="color: #6a5840; font-size: 14px;">
      If you didn't request this, ignore this email — nothing happens until you
      click the link.
    </p>
  </body>
</html>`;
}

function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function isValidEmail(email) {
  if (!email || email.length > 254) return false;
  if (/[\r\n]/.test(email)) return false; // header-injection guard
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function generateToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = base64UrlEncode(bytes);
  const tokenHash = await sha256Hex(token);
  return { token, tokenHash };
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function redirectToSite(env, confirmed) {
  const url = new URL(env.SITE_URL);
  url.searchParams.set("confirmed", confirmed);
  url.hash = "signup";
  return Response.redirect(url.toString(), 302);
}

function corsHeaders(request, env) {
  const headers = { Vary: "Origin" };
  const origin = request.headers.get("Origin");
  if (origin && origin === env.ALLOWED_ORIGIN) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function handleOptions(request, env) {
  return new Response(null, {
    status: 204,
    headers: corsHeaders(request, env),
  });
}

function json(body, status, request, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(request, env),
    },
  });
}
