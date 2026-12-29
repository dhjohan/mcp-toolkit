import { Router, type Request, type Response } from "express";

/**
 * The minimal audit console (Step 7): a public static page for reading the
 * audit ledger and verifying the chain.
 *
 * Security posture (binding constraints from the plan):
 *
 * - **No secrets in the page.** The HTML/JS/CSS are static and public; the
 *   bearer token lives only in the visitor's `sessionStorage` and is sent
 *   only to this server's `/api/audit` endpoints as an `Authorization:
 *   Bearer` header. No cookies, no localStorage, no token in URLs or logs.
 * - **No build step, no third-party code.** The page is one HTML document,
 *   one script, one stylesheet, all served from this process.
 * - **Strict CSP.** `default-src 'self'` with `base-uri 'none'`,
 *   `form-action 'none'`, `object-src 'none'`, and `frame-ancestors 'none'`;
 *   no inline scripts, styles, or event handlers, so nothing needs
 *   `'unsafe-inline'` and a XSS cannot exfiltrate via injected markup.
 *   `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` are
 *   sent on every console response.
 * - **GET-only.** Every API call is a GET; the console posts nothing, so
 *   there is no CSRF surface here (the `/approve` POST keeps its own Origin
 *   check).
 * - **XSS-safe rendering.** Event rows are built with `createElement` and
 *   `textContent`; stored data is never assigned to `innerHTML`.
 *
 * The console holds no approval logic: proposal ids are shown as plain text,
 * and an approver acts out of band at `POST /approve/:proposalId` with their
 * own bearer token.
 */

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";

const CONSOLE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>MCP Guard — Audit Console</title>
    <link rel="stylesheet" href="/console/console.css" />
    <script src="/console/app.js" defer></script>
  </head>
  <body>
    <header>
      <h1>MCP Guard audit console</h1>
      <p class="notice">
        Read-only debugging surface for the audit ledger. The bearer token you
        enter is kept only in this tab's session storage and is sent only to
        this server's <code>/api/audit</code> endpoints as an
        <code>Authorization: Bearer</code> header. No cookies, no
        third-party code, no build step.
      </p>
    </header>

    <section>
      <h2>Access token</h2>
      <label for="token">Bearer token (requires the <code>mcp:audit</code> scope)</label>
      <input id="token" type="password" autocomplete="off" spellcheck="false" />
      <button id="save-token" type="button">Save</button>
      <button id="clear-token" type="button">Clear</button>
      <p id="token-status"></p>
    </section>

    <section>
      <h2>Chain integrity</h2>
      <button id="verify" type="button">Verify chain integrity</button>
      <button id="head" type="button">Show chain head</button>
      <pre id="integrity-result"></pre>
    </section>

    <section>
      <h2>Events</h2>
      <label for="tool-filter">Tool filter</label>
      <input id="tool-filter" type="text" placeholder="e.g. list_projects" />
      <label for="limit">Limit</label>
      <input id="limit" type="number" min="1" max="200" value="50" />
      <button id="refresh-events" type="button">Refresh</button>
      <p id="events-status"></p>
      <table>
        <thead>
          <tr>
            <th>Seq</th>
            <th>When (UTC)</th>
            <th>Tool</th>
            <th>Actor</th>
            <th>Client</th>
            <th>Decision</th>
            <th>Proposal</th>
            <th>Redacted</th>
          </tr>
        </thead>
        <tbody id="events-body"></tbody>
      </table>
    </section>

    <footer>
      <p>
        Approvals are decided out of band at POST /approve/:proposalId with an approver bearer token.
      </p>
    </footer>
  </body>
</html>
`;

// Written without template literals or backticks on purpose: the whole
// module is one file, and this keeps the script trivially safe to embed.
const CONSOLE_JS = `"use strict";
(() => {
  const TOKEN_KEY = "mcp-guard-audit-token";

  function el(id) {
    return document.getElementById(id);
  }

  function currentToken() {
    try {
      return sessionStorage.getItem(TOKEN_KEY) || "";
    } catch (error) {
      return "";
    }
  }

  function storeToken(value) {
    try {
      if (value === "") {
        sessionStorage.removeItem(TOKEN_KEY);
      } else {
        sessionStorage.setItem(TOKEN_KEY, value);
      }
    } catch (error) {
      // Storage unavailable (for example private mode): stay functional
      // without persistence.
    }
  }

  function setStatus(id, message) {
    el(id).textContent = message;
  }

  async function apiGet(path) {
    const token = currentToken();
    const headers = token === "" ? {} : { authorization: "Bearer " + token };
    const response = await fetch(path, { headers });
    if (response.status === 401) {
      throw new Error("unauthorized");
    }
    if (response.status === 403) {
      throw new Error("forbidden");
    }
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    return response.json();
  }

  function handleFailure(error) {
    const message = error && error.message ? error.message : String(error);
    if (message === "unauthorized") {
      setStatus(
        "token-status",
        "Token missing or rejected (401). Paste a bearer token with the mcp:audit scope.",
      );
    } else if (message === "forbidden") {
      setStatus(
        "token-status",
        "Forbidden (403): the token lacks the mcp:audit scope.",
      );
    } else {
      setStatus("token-status", "Request failed (" + message + ")");
    }
  }

  async function verifyChain() {
    setStatus("integrity-result", "Verifying...");
    try {
      const result = await apiGet("/api/audit/verify");
      const lines = [
        "valid: " + String(result.valid),
        "totalVerified: " + String(result.totalVerified),
        "brokenAtSeqId: " +
          (result.brokenAtSeqId === null
            ? "null"
            : String(result.brokenAtSeqId)),
      ];
      setStatus("integrity-result", lines.join("\\n"));
      setStatus("token-status", "");
    } catch (error) {
      setStatus("integrity-result", "");
      handleFailure(error);
    }
  }

  async function showHead() {
    try {
      const head = await apiGet("/api/audit/head");
      setStatus(
        "integrity-result",
        head.seqId === null
          ? "Ledger is empty (no chain head)."
          : "Chain head\\nseqId: " +
              String(head.seqId) +
              "\\nrowHash: " +
              String(head.rowHash),
      );
      setStatus("token-status", "");
    } catch (error) {
      handleFailure(error);
    }
  }

  function cell(text) {
    const td = document.createElement("td");
    td.textContent = text;
    return td;
  }

  function proposalCell(proposalId) {
    const td = document.createElement("td");
    if (typeof proposalId === "string" && proposalId !== "") {
      // Plain text only: approvals happen out of band at the approval
      // endpoint with an approver bearer token, and the console holds no
      // approval logic.
      const code = document.createElement("code");
      code.textContent = proposalId;
      td.appendChild(code);
    } else {
      td.textContent = "-";
    }
    return td;
  }

  async function refreshEvents() {
    setStatus("events-status", "Loading...");
    const params = new URLSearchParams();
    params.set("limit", el("limit").value || "50");
    const tool = el("tool-filter").value.trim();
    if (tool !== "") {
      params.set("tool", tool);
    }
    try {
      const payload = await apiGet("/api/audit/events?" + params.toString());
      const body = el("events-body");
      while (body.firstChild) {
        body.removeChild(body.firstChild);
      }
      for (const event of payload.events) {
        const tr = document.createElement("tr");
        tr.appendChild(cell(String(event.seqId)));
        tr.appendChild(
          cell(new Date(event.occurredAtUs / 1000).toISOString()),
        );
        tr.appendChild(cell(String(event.toolName)));
        tr.appendChild(cell(String(event.actorUserId)));
        tr.appendChild(cell(String(event.clientId)));
        tr.appendChild(cell(String(event.policyDecision)));
        tr.appendChild(proposalCell(event.proposalId));
        tr.appendChild(cell(String(event.redactedCount)));
        body.appendChild(tr);
      }
      setStatus(
        "events-status",
        payload.events.length +
          " event(s)" +
          (payload.hasMore
            ? " (more available - raise the limit or narrow the filter)"
            : ""),
      );
      setStatus("token-status", "");
    } catch (error) {
      setStatus("events-status", "");
      handleFailure(error);
    }
  }

  function init() {
    if (currentToken() !== "") {
      setStatus(
        "token-status",
        "A token is active in this tab's session storage (not shown).",
      );
    }
    el("save-token").addEventListener("click", () => {
      const value = el("token").value.trim();
      storeToken(value);
      el("token").value = "";
      setStatus(
        "token-status",
        value === ""
          ? "Token cleared."
          : "Token stored in this tab's session storage.",
      );
    });
    el("clear-token").addEventListener("click", () => {
      storeToken("");
      el("token").value = "";
      setStatus("token-status", "Token cleared.");
    });
    el("verify").addEventListener("click", () => {
      void verifyChain();
    });
    el("head").addEventListener("click", () => {
      void showHead();
    });
    el("refresh-events").addEventListener("click", () => {
      void refreshEvents();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
`;

const CONSOLE_CSS = `:root {
  color-scheme: light dark;
}
body {
  font-family: system-ui, sans-serif;
  margin: 2rem auto;
  max-width: 64rem;
  padding: 0 1rem;
}
h1 {
  font-size: 1.4rem;
}
h2 {
  font-size: 1.1rem;
  margin-top: 1.5rem;
}
.notice {
  opacity: 0.8;
}
section {
  margin-bottom: 1.5rem;
}
input {
  margin: 0 0.5rem 0 0.25rem;
  padding: 0.25rem;
}
button {
  margin-right: 0.5rem;
  padding: 0.25rem 0.75rem;
}
table {
  border-collapse: collapse;
  width: 100%;
  margin-top: 0.5rem;
}
th,
td {
  border: 1px solid rgba(128, 128, 128, 0.5);
  padding: 0.25rem 0.5rem;
  text-align: left;
  font-size: 0.85rem;
}
pre {
  background: rgba(128, 128, 128, 0.15);
  padding: 0.5rem;
  white-space: pre-wrap;
}
#token-status,
#events-status {
  font-size: 0.85rem;
}
footer {
  font-size: 0.85rem;
  opacity: 0.8;
}
`;

/**
 * Serves the console page and its two static assets. Public by design: the
 * content carries no secrets, and every API call the page makes is
 * authenticated by the visitor's own token. `no-store` keeps the page (and
 * especially any intermediate cache) from retaining anything between
 * sessions.
 */
export function createConsoleRouter(): Router {
  const router = Router();

  const securityHeaders = (response: Response): void => {
    response
      .set("Content-Security-Policy", CONTENT_SECURITY_POLICY)
      .set("Cache-Control", "no-store")
      .set("X-Content-Type-Options", "nosniff")
      .set("Referrer-Policy", "no-referrer");
  };

  router.get("/", (_request: Request, response: Response) => {
    securityHeaders(response);
    response.status(200).type("html").send(CONSOLE_HTML);
  });

  router.get("/app.js", (_request: Request, response: Response) => {
    securityHeaders(response);
    response.status(200).type("js").send(CONSOLE_JS);
  });

  router.get("/console.css", (_request: Request, response: Response) => {
    securityHeaders(response);
    response.status(200).type("css").send(CONSOLE_CSS);
  });

  return router;
}
