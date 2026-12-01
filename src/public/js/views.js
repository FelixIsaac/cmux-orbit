import { icon, providerLabel } from "./icons.js";
import { escapeHtml, formatRelativeTime, renderMarkdown, shortPath } from "./markdown.js";

export function renderFeedCardHtml(item, state, opts = {}) {
  if (!item) return "";
  const reqId = item.requestId || item.id;
  const kindLabel =
    item.kind === "permissionRequest"
      ? "Permission"
      : item.kind === "exitPlan"
      ? "Plan Approval"
      : item.kind === "question"
      ? "Question"
      : "Action Required";

  let controlsHtml = "";

  if (item.kind === "permissionRequest") {
    controlsHtml = `
      <div class="feed-actions">
        <button type="button" class="btn btn-accent btn-sm" data-feed-perm="once" data-req-id="${escapeHtml(reqId)}">${icon("check", 13)} Allow Once</button>
        ${item.supportsAlways ? `<button type="button" class="btn btn-sm" data-feed-perm="always" data-req-id="${escapeHtml(reqId)}">Always</button>` : ""}
        ${item.supportsAll ? `<button type="button" class="btn btn-sm" data-feed-perm="all" data-req-id="${escapeHtml(reqId)}">Allow All</button>` : ""}
        ${item.supportsBypass ? `<button type="button" class="btn btn-sm" data-feed-perm="bypass" data-req-id="${escapeHtml(reqId)}">Bypass</button>` : ""}
        <button type="button" class="btn btn-danger btn-sm" data-feed-perm="deny" data-req-id="${escapeHtml(reqId)}">${icon("x", 13)} Deny</button>
      </div>
    `;
  } else if (item.kind === "exitPlan") {
    const fb = state.planFeedback[reqId] || "";
    controlsHtml = `
      <div class="feed-actions">
        <button type="button" class="btn btn-accent btn-sm" data-feed-plan="auto" data-req-id="${escapeHtml(reqId)}">${icon("check", 13)} Approve Plan</button>
        <button type="button" class="btn btn-sm" data-feed-plan="manual" data-req-id="${escapeHtml(reqId)}">Approve (Manual)</button>
      </div>
      <div style="display:flex;gap:6px;margin-top:2px;">
        <input type="text" class="input" style="height:30px;font-size:12.5px;" placeholder="Optional feedback to revise plan..." value="${escapeHtml(fb)}" data-plan-feedback="${escapeHtml(reqId)}" />
        <button type="button" class="btn btn-sm" data-feed-plan="replan" data-req-id="${escapeHtml(reqId)}">Revise</button>
      </div>
    `;
  } else if (item.kind === "question") {
    const questions = Array.isArray(item.questions) && item.questions.length > 0
      ? item.questions
      : [{ id: "q0", prompt: item.title, multiSelect: !!item.questionMultiSelect, options: item.questionOptions || [] }];
    const selectedSet = state.questionSelections[reqId] || new Set();
    const isMulti = questions.some((q) => q.multiSelect);

    controlsHtml = `
      <div class="feed-options-grid">
        ${questions.map((q) => `
          ${questions.length > 1 ? `<div style="font-size:12px;font-weight:600;color:var(--ink-secondary);margin-top:4px;">${escapeHtml(q.prompt)}</div>` : ""}
          ${(q.options || []).map((opt) => {
            const val = opt.id || opt.label;
            const checked = selectedSet.has(val);
            return `
              <button type="button" class="feed-option-item ${checked ? "selected" : ""}" data-feed-q-opt="${escapeHtml(val)}" data-req-id="${escapeHtml(reqId)}" data-multi="${q.multiSelect ? "1" : "0"}">
                ${checked ? icon("check", 14) : `<span style="width:14px;display:inline-block;"></span>`}
                <span>${escapeHtml(opt.label)}</span>
              </button>
            `;
          }).join("")}
        `).join("")}
      </div>
      ${isMulti ? `
        <div class="feed-actions">
          <button type="button" class="btn btn-accent btn-sm" data-feed-q-submit="${escapeHtml(reqId)}">Submit Selection</button>
        </div>
      ` : ""}
    `;
  }

  return `
    <div class="feed-card">
      <div class="feed-card-head">
        <span class="feed-card-kicker">${escapeHtml(kindLabel)}${item.source ? ` · ${escapeHtml(item.source)}` : ""}</span>
        ${opts.showJump && item.surfaceId ? `<button type="button" class="btn btn-ghost btn-sm" data-jump-surface="${escapeHtml(item.surfaceId)}" data-jump-ws="${escapeHtml(item.workspaceId || "")}">Open Surface</button>` : ""}
      </div>
      <div class="feed-card-title">${escapeHtml(item.title || "Waiting for confirmation")}</div>
      ${item.detail ? `<pre class="feed-card-detail">${escapeHtml(item.detail)}</pre>` : ""}
      ${controlsHtml}
    </div>
  `;
}

export function renderPromptFallbackHtml(prompt, workspaceId, surfaceId) {
  if (!prompt) return "";
  return `
    <div class="feed-card">
      <div class="feed-card-head">
        <span class="feed-card-kicker">Prompt Detected</span>
      </div>
      <div class="feed-card-title">${escapeHtml(prompt.title || "Awaiting input")}</div>
      ${prompt.subtitle ? `<div style="font-size:12.5px;color:var(--ink-secondary);">${escapeHtml(prompt.subtitle)}</div>` : ""}
      ${prompt.rawSnippet ? `<pre class="feed-card-detail">${escapeHtml(prompt.rawSnippet)}</pre>` : ""}
      <div class="feed-actions">
        ${(prompt.options || []).map((opt, idx) => {
          const cls = opt.style === "danger" ? "btn-danger" : idx === 0 || opt.style === "primary" ? "btn-accent" : "";
          return `<button type="button" class="btn btn-sm ${cls}" data-answer-prompt-key="${escapeHtml(opt.key)}" data-ws-id="${escapeHtml(workspaceId)}" data-surf-id="${escapeHtml(surfaceId)}">${escapeHtml(opt.label)}</button>`;
        }).join("")}
      </div>
    </div>
  `;
}

export function renderInboxPage(state) {
  const snap = state.dashboard;
  const feedItems = snap?.feedItems || [];
  const messages = state.agentMessages.length > 0 ? state.agentMessages : (snap?.agentMessages || []);
  const notifications = snap?.notifications || [];
  const unreadNotifs = notifications.filter((n) => !n.isRead).length;

  return `
    <div class="page-wrap">
      <div class="page-head">
        <div>
          <h1 class="page-title">Inbox</h1>
          <p class="page-sub">Approvals, inter-agent messages, and notifications across cmux.</p>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-sm" data-open-modal="agent-msg">${icon("plus", 14)} Message Agent</button>
          ${unreadNotifs > 0 ? `<button type="button" class="btn btn-sm" data-notif-read-all>Mark All Read</button>` : ""}
        </div>
      </div>

      ${feedItems.length > 0 ? `
        <section>
          <div class="section-label">Pending Approvals (${feedItems.length})</div>
          <div style="display:flex;flex-direction:column;gap:10px;">
            ${feedItems.map((item) => renderFeedCardHtml(item, state, { showJump: true })).join("")}
          </div>
        </section>
      ` : ""}

      <section>
        <div class="section-label">Agent Messages (${messages.length})</div>
        ${messages.length === 0 ? `
          <div class="list-card">
            <div class="empty-state" style="padding:28px 16px;">
              <p>No agent hook messages yet. Send one to coordinate between running sessions.</p>
            </div>
          </div>
        ` : `
          <div class="list-card">
            ${messages.map((m) => `
              <div class="list-row">
                <div class="list-row-main">
                  <div class="list-row-title">${escapeHtml(m.senderName || "Agent")}</div>
                  <div class="list-row-body">${escapeHtml(m.body || "")}</div>
                  <div class="list-row-meta">
                    <span class="provider-tag">${escapeHtml(m.state || "queued")}</span>
                    ${m.createdAt ? `<span class="tabular">${escapeHtml(formatRelativeTime(m.createdAt))}</span>` : ""}
                  </div>
                </div>
                <div style="display:flex;gap:4px;flex-shrink:0;">
                  <button type="button" class="btn btn-sm" data-reply-agent-msg="${escapeHtml(m.id)}" data-reply-sender="${escapeHtml(m.senderName || "Agent")}">${icon("reply", 13)} Reply</button>
                  ${!m.readAt ? `<button type="button" class="btn btn-ghost btn-sm" data-mark-msg-read="${escapeHtml(m.id)}">Read</button>` : ""}
                </div>
              </div>
            `).join("")}
          </div>
        `}
      </section>

      <section>
        <div class="section-label">Notifications (${notifications.length})</div>
        ${notifications.length === 0 ? `
          <div class="list-card">
            <div class="empty-state" style="padding:28px 16px;">
              <p>No active notifications.</p>
            </div>
          </div>
        ` : `
          <div class="list-card">
            ${notifications.map((n) => `
              <div class="list-row" style="${n.isRead ? "opacity:0.65;" : ""}">
                <div class="list-row-main">
                  <div class="list-row-title">${escapeHtml(n.title || "Notification")}</div>
                  ${n.subtitle || n.body ? `<div class="list-row-body">${escapeHtml(n.body || n.subtitle || "")}</div>` : ""}
                  <div class="list-row-meta">
                    ${n.tabTitle ? `<span>${escapeHtml(n.tabTitle)}</span>` : ""}
                    ${n.createdAt ? `<span class="tabular">${escapeHtml(formatRelativeTime(n.createdAt))}</span>` : ""}
                  </div>
                </div>
                <div style="display:flex;gap:4px;flex-shrink:0;">
                  ${n.surfaceId ? `<button type="button" class="btn btn-sm" data-jump-surface="${escapeHtml(n.surfaceId)}" data-jump-ws="${escapeHtml(n.workspaceId || "")}">Open</button>` : ""}
                  ${!n.isRead ? `<button type="button" class="btn btn-ghost btn-sm" data-notif-read="${escapeHtml(n.id)}">Read</button>` : ""}
                  <button type="button" class="icon-btn" title="Dismiss" data-notif-dismiss="${escapeHtml(n.id)}">${icon("x", 14)}</button>
                </div>
              </div>
            `).join("")}
          </div>
        `}
      </section>
    </div>
  `;
}

export function renderRelayPage(state) {
  const workspaces = state.dashboard?.workspaces || [];
  const allSurfaces = [];
  for (const ws of workspaces) {
    for (const s of ws.surfaces || []) {
      if (s.kind !== "browser" && s.kind !== "markdown") {
        allSurfaces.push({ ws, s });
      }
    }
  }

  const r = state.relay;
  const providers = (state.providerCatalog || []).filter((p) => p.provider !== "shell");
  const activeProv = providers.find((p) => p.provider === r.provider) || providers[0];
  const models = activeProv?.models || [];
  const activeModel = models.find((m) => m.id === r.model) || models[0];
  const efforts = activeModel?.efforts || [];

  return `
    <div class="page-wrap">
      <div class="page-head">
        <div>
          <h1 class="page-title">Relay</h1>
          <p class="page-sub">Hand off Markdown, plans, or context between Claude, Codex, Antigravity, Grok, and Pi.</p>
        </div>
        ${state.surfaceDetail?.messages?.length ? `
          <button type="button" class="btn btn-sm" data-relay-pull-current>${icon("copy", 13)} Pull Latest Turn</button>
        ` : ""}
      </div>

      <form class="form-stack" id="relay-form">
        <div class="field">
          <label>Destination Mode</label>
          <div class="segmented" style="align-self:flex-start;">
            <button type="button" class="seg-btn ${r.mode === "existing" ? "active" : ""}" data-relay-mode="existing">Existing Surface</button>
            <button type="button" class="seg-btn ${r.mode === "spawn" ? "active" : ""}" data-relay-mode="spawn">Spawn New Provider</button>
          </div>
        </div>

        ${r.mode === "existing" ? `
          <div class="form-grid-2">
            <div class="field">
              <label for="relay-target-surface">Target Surface</label>
              <select id="relay-target-surface" class="select" data-relay-field="targetKey">
                <option value="">Select a running agent surface...</option>
                ${allSurfaces.map(({ ws, s }) => {
                  const key = `${ws.id}::${s.id}`;
                  return `<option value="${escapeHtml(key)}" ${r.targetKey === key ? "selected" : ""}>${escapeHtml(ws.title)} — ${escapeHtml(s.title)} (${escapeHtml(providerLabel(s.agentKind))})</option>`;
                }).join("")}
              </select>
            </div>
            <div class="field">
              <label for="relay-delivery">Delivery Method</label>
              <select id="relay-delivery" class="select" data-relay-field="deliveryMode">
                <option value="terminal" ${r.deliveryMode === "terminal" ? "selected" : ""}>Direct Prompt (Paste + Enter)</option>
                <option value="hook" ${r.deliveryMode === "hook" ? "selected" : ""}>cmux Agent Hook Inbox (Fallback to Prompt)</option>
              </select>
            </div>
          </div>
        ` : `
          <div class="field">
            <label>Provider</label>
            <div class="provider-grid">
              ${providers.map((p) => `
                <button type="button" class="provider-card ${r.provider === p.provider ? "active" : ""}" data-relay-provider="${escapeHtml(p.provider)}">
                  <span class="provider-card-title">${escapeHtml(p.label)}</span>
                  <span class="provider-card-sub">${p.models.length} model${p.models.length === 1 ? "" : "s"}</span>
                </button>
              `).join("")}
            </div>
          </div>

          <div class="form-grid-2">
            <div class="field">
              <label for="relay-spawn-ws">Target Workspace</label>
              <select id="relay-spawn-ws" class="select" data-relay-field="spawnWorkspaceId">
                ${workspaces.map((ws) => `<option value="${escapeHtml(ws.id)}" ${r.spawnWorkspaceId === ws.id ? "selected" : ""}>${escapeHtml(ws.title)} (${escapeHtml(shortPath(ws.cwd))})</option>`).join("")}
              </select>
            </div>
            <div class="field">
              <label for="relay-spawn-model">Model</label>
              <select id="relay-spawn-model" class="select" data-relay-field="model">
                ${models.map((m) => `<option value="${escapeHtml(m.id)}" ${r.model === m.id ? "selected" : ""}>${escapeHtml(m.displayName)}</option>`).join("")}
              </select>
            </div>
          </div>

          ${efforts.length > 0 ? `
            <div class="field">
              <label for="relay-spawn-effort">Reasoning Effort</label>
              <select id="relay-spawn-effort" class="select" data-relay-field="effort">
                ${efforts.map((e) => `<option value="${escapeHtml(e.id)}" ${r.effort === e.id ? "selected" : ""}>${escapeHtml(e.displayName)}${e.description ? ` — ${escapeHtml(e.description)}` : ""}</option>`).join("")}
              </select>
            </div>
          ` : ""}
        `}

        <div class="field">
          <label for="relay-instruction">Instruction (optional)</label>
          <input id="relay-instruction" type="text" class="input" placeholder="e.g. Review this plan for edge cases and propose a tighter implementation." value="${escapeHtml(r.instruction)}" data-relay-field="instruction" />
        </div>

        <div class="field">
          <label for="relay-content">Markdown Payload</label>
          <textarea id="relay-content" class="textarea mono" style="min-height:190px;font-size:13px;" placeholder="Paste Markdown, specs, diffs, or pull a turn from any surface..." data-relay-field="content">${escapeHtml(r.content)}</textarea>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
          <span style="font-size:12px;color:var(--ink-muted);">From: ${escapeHtml(r.fromLabel || "cmux Orbit")}</span>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn" data-relay-clear>Clear</button>
            <button type="submit" class="btn btn-accent">${icon("relay", 14)} ${r.mode === "spawn" ? "Spawn & Relay" : "Send Relay"}</button>
          </div>
        </div>
      </form>
    </div>
  `;
}

export function renderVaultPage(state) {
  const v = state.vault;

  if (v.selected) {
    const s = v.selected;
    return `
      <div class="page-wrap">
        <div class="page-head">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <button type="button" class="icon-btn" data-vault-back>${icon("back", 17)}</button>
            <div style="min-width:0;">
              <h1 class="page-title" style="font-size:16px;">${escapeHtml(s.title || s.session_id)}</h1>
              <p class="page-sub">${escapeHtml(providerLabel(s.agent))} · ${escapeHtml(shortPath(s.cwd || ""))}</p>
            </div>
          </div>
          ${s.resume_command ? `
            <button type="button" class="btn btn-accent btn-sm" data-vault-resume>${icon("play", 13)} Resume in cmux</button>
          ` : ""}
        </div>

        ${v.loadingTranscript ? `
          <div class="empty-state"><p>Loading transcript...</p></div>
        ` : v.transcript.length === 0 ? `
          <div class="empty-state"><p>No parsed messages in this archive.</p></div>
        ` : `
          <div style="display:flex;flex-direction:column;gap:20px;">
            ${v.transcript.map((msg) => `
              <article class="turn ${msg.role === "user" ? "turn-user" : ""}">
                <div class="turn-head">
                  <div class="turn-meta">
                    <span class="turn-author">${msg.role === "user" ? "You" : escapeHtml(providerLabel(s.agent))}</span>
                    ${msg.timestamp ? `<span class="tabular">${escapeHtml(formatRelativeTime(msg.timestamp))}</span>` : ""}
                  </div>
                  <div class="turn-actions">
                    <button type="button" class="turn-action-btn" data-copy-text="${escapeHtml(msg.text || "")}">${icon("copy", 12)} Copy</button>
                    <button type="button" class="turn-action-btn" data-relay-text="${escapeHtml(msg.text || "")}" data-relay-from="${escapeHtml(s.title || "Vault")}">${icon("relay", 12)} Relay</button>
                  </div>
                </div>
                <div class="prose">${renderMarkdown(msg.text || "")}</div>
              </article>
            `).join("")}
          </div>
        `}
      </div>
    `;
  }

  const agents = ["all", "claude", "codex", "antigravity", "grok", "pi"];
  return `
    <div class="page-wrap">
      <div class="page-head">
        <div>
          <h1 class="page-title">Vault</h1>
          <p class="page-sub">Search and resume archived sessions across all providers.</p>
        </div>
        <button type="button" class="btn btn-sm" data-vault-refresh>${icon("refresh", 13)} Refresh</button>
      </div>

      <div style="display:flex;flex-direction:column;gap:10px;">
        <div class="search-field">
          ${icon("search", 14)}
          <input type="search" id="vault-search-input" placeholder="Search transcripts, titles, directories..." value="${escapeHtml(v.query)}" />
        </div>
        <div class="filter-strip" style="flex-wrap:wrap;">
          ${agents.map((ag) => `
            <button type="button" class="filter-btn ${v.agent === ag ? "active" : ""}" data-vault-agent="${ag}">
              ${ag === "all" ? "All" : providerLabel(ag)}
            </button>
          `).join("")}
        </div>
      </div>

      ${v.loading ? `
        <div class="empty-state"><p>Searching vault...</p></div>
      ` : v.items.length === 0 ? `
        <div class="empty-state">
          <h3>No matching sessions</h3>
          <p>Try a different keyword or provider filter.</p>
        </div>
      ` : `
        <div class="list-card">
          ${v.items.map((item, idx) => `
            <div class="list-row" style="cursor:pointer;" data-vault-open="${idx}">
              <div class="list-row-main">
                <div class="list-row-title">${escapeHtml(item.title || item.session_id || "Untitled session")}</div>
                <div class="list-row-meta">
                  <span class="provider-tag">${escapeHtml(providerLabel(item.agent))}</span>
                  ${item.cwd ? `<span class="mono">${escapeHtml(shortPath(item.cwd))}</span>` : ""}
                  ${item.modified ? `<span class="tabular">${escapeHtml(formatRelativeTime(item.modified))}</span>` : ""}
                </div>
              </div>
              ${icon("chevronRight", 15)}
            </div>
          `).join("")}
        </div>
      `}
    </div>
  `;
}

export function renderSpawnModal(state) {
  const sp = state.spawn;
  const providers = state.providerCatalog || [];
  const activeProv = providers.find((p) => p.provider === sp.provider) || providers[0];
  const models = activeProv?.models || [];
  const activeModel = models.find((m) => m.id === sp.model) || models[0];
  const efforts = activeModel?.efforts || [];
  const recents = state.dashboard?.recentDirectories || [];

  return `
    <div class="scrim center" data-close-modal>
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="New Session">
        <div class="modal-head">
          <h3>New Session</h3>
          <button type="button" class="icon-btn" data-close-modal>${icon("x", 16)}</button>
        </div>
        <form id="spawn-form" class="modal-body">
          <div class="field">
            <label>Target</label>
            <div class="segmented" style="align-self:flex-start;">
              <button type="button" class="seg-btn ${sp.target === "workspace" ? "active" : ""}" data-spawn-target="workspace">New Workspace</button>
              <button type="button" class="seg-btn ${sp.target === "surface" ? "active" : ""}" data-spawn-target="surface" ${!state.selectedWorkspaceId ? "disabled" : ""}>New Tab Here</button>
            </div>
          </div>

          <div class="field">
            <label>Provider</label>
            <div class="provider-grid">
              ${providers.map((p) => `
                <button type="button" class="provider-card ${sp.provider === p.provider ? "active" : ""}" data-spawn-provider="${escapeHtml(p.provider)}">
                  <span class="provider-card-title">${escapeHtml(p.label)}</span>
                  <span class="provider-card-sub">${p.models.length ? `${p.models.length} models` : p.command || "shell"}</span>
                </button>
              `).join("")}
            </div>
          </div>

          ${models.length > 0 ? `
            <div class="form-grid-2">
              <div class="field">
                <label for="spawn-model">Model</label>
                <select id="spawn-model" class="select" data-spawn-field="model">
                  ${models.map((m) => `<option value="${escapeHtml(m.id)}" ${sp.model === m.id ? "selected" : ""}>${escapeHtml(m.displayName)}</option>`).join("")}
                </select>
              </div>
              ${efforts.length > 0 ? `
                <div class="field">
                  <label for="spawn-effort">Effort</label>
                  <select id="spawn-effort" class="select" data-spawn-field="effort">
                    ${efforts.map((e) => `<option value="${escapeHtml(e.id)}" ${sp.effort === e.id ? "selected" : ""}>${escapeHtml(e.displayName)}</option>`).join("")}
                  </select>
                </div>
              ` : `<div></div>`}
            </div>
          ` : ""}

          <div class="field">
            <label for="spawn-cwd">Working Directory</label>
            <div style="display:flex;gap:6px;">
              <input id="spawn-cwd" type="text" class="input mono" style="font-size:12.5px;" value="${escapeHtml(sp.cwd)}" placeholder="~/Projects" data-spawn-field="cwd" />
              <button type="button" class="btn" data-spawn-browse>${icon("folder", 14)}</button>
            </div>
            ${recents.length > 0 ? `
              <div class="doc-file-strip" style="margin-top:4px;">
                ${recents.slice(0, 6).map((d) => `
                  <button type="button" class="pill-tab" data-spawn-pick-dir="${escapeHtml(d.path)}">${escapeHtml(d.label || d.name || shortPath(d.path))}</button>
                `).join("")}
              </div>
            ` : ""}
            ${sp.dirBrowser ? `
              <div class="list-card" style="margin-top:6px;max-height:170px;overflow-y:auto;">
                ${sp.dirBrowser.parentPath ? `
                  <button type="button" class="popover-row" data-spawn-browse-path="${escapeHtml(sp.dirBrowser.parentPath)}">
                    <span class="mono">..</span>
                  </button>
                ` : ""}
                ${(sp.dirBrowser.items || []).map((ent) => `
                  <button type="button" class="popover-row" data-spawn-browse-path="${escapeHtml(ent.path)}">
                    <span>${escapeHtml(ent.name || shortPath(ent.path))}</span>
                    <span class="popover-row-desc mono">${escapeHtml(shortPath(ent.path))}</span>
                  </button>
                `).join("")}
              </div>
            ` : ""}
          </div>

          <div class="field">
            <label for="spawn-title">Title (optional)</label>
            <input id="spawn-title" type="text" class="input" value="${escapeHtml(sp.title)}" placeholder="Leave blank to use provider default" data-spawn-field="title" />
          </div>

          <div class="field">
            <label for="spawn-prompt">Initial Prompt (optional)</label>
            <textarea id="spawn-prompt" class="textarea" style="min-height:76px;" placeholder="Optional prompt sent right after launch..." data-spawn-field="initialPrompt">${escapeHtml(sp.initialPrompt)}</textarea>
          </div>
        </form>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" form="spawn-form" class="btn btn-accent">${icon("plus", 14)} Launch</button>
        </div>
      </div>
    </div>
  `;
}

export function renderAgentMessageModal(state) {
  const m = state.agentMsgDraft;
  const workspaces = state.dashboard?.workspaces || [];
  const allSurfaces = [];
  for (const ws of workspaces) {
    for (const s of ws.surfaces || []) {
      if (s.kind !== "browser" && s.kind !== "markdown") allSurfaces.push({ ws, s });
    }
  }

  return `
    <div class="scrim center" data-close-modal>
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="Message Agent">
        <div class="modal-head">
          <h3>${m.replyToMessageId ? `Reply to ${escapeHtml(m.replySender || "Agent")}` : "Message Agent"}</h3>
          <button type="button" class="icon-btn" data-close-modal>${icon("x", 16)}</button>
        </div>
        <form id="agent-msg-form" class="modal-body">
          ${!m.replyToMessageId ? `
            <div class="field">
              <label for="agent-msg-target">Target Surface</label>
              <select id="agent-msg-target" class="select" data-agent-msg-field="targetKey" required>
                <option value="">Choose target...</option>
                ${allSurfaces.map(({ ws, s }) => {
                  const key = `${ws.id}::${s.id}`;
                  return `<option value="${escapeHtml(key)}" ${m.targetKey === key ? "selected" : ""}>${escapeHtml(ws.title)} — ${escapeHtml(s.title)} (${escapeHtml(providerLabel(s.agentKind))})</option>`;
                }).join("")}
              </select>
            </div>
            <div class="field">
              <label for="agent-msg-mode">Delivery</label>
              <select id="agent-msg-mode" class="select" data-agent-msg-field="deliveryMode">
                <option value="hook" ${m.deliveryMode === "hook" ? "selected" : ""}>cmux Agent Hook Inbox</option>
                <option value="terminal" ${m.deliveryMode === "terminal" ? "selected" : ""}>Direct Terminal Prompt</option>
              </select>
            </div>
          ` : ""}
          <div class="field">
            <label for="agent-msg-text">Message (Markdown supported)</label>
            <textarea id="agent-msg-text" class="textarea" placeholder="Write instructions or reply..." data-agent-msg-field="text" required>${escapeHtml(m.text)}</textarea>
          </div>
        </form>
        <div class="modal-foot">
          <button type="button" class="btn" data-close-modal>Cancel</button>
          <button type="submit" form="agent-msg-form" class="btn btn-accent">Send</button>
        </div>
      </div>
    </div>
  `;
}

export function renderInspectorDrawer(state, ws, surface) {
  if (!ws || !surface) return "";
  const detail = state.surfaceDetail;
  const telem = detail?.telemetry;
  const ins = state.inspector;
  const lanes = [
    { id: "auto", label: "Auto" },
    { id: "todo", label: "To Do" },
    { id: "working", label: "Working" },
    { id: "needs-attention", label: "Needs Attention" },
    { id: "review", label: "Review" },
    { id: "done", label: "Done" },
  ];

  return `
    <div class="scrim" data-close-modal>
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="Workspace Inspector">
        <div class="modal-head">
          <h3>Workspace & Surface</h3>
          <button type="button" class="icon-btn" data-close-modal>${icon("x", 16)}</button>
        </div>
        <div class="modal-body">
          <section>
            <div class="section-label">Status Lane</div>
            <div class="lane-grid">
              ${lanes.map((lane) => `
                <button type="button" class="btn btn-sm ${ins.statusLane === lane.id ? "btn-accent" : ""}" data-ws-lane="${lane.id}">${lane.label}</button>
              `).join("")}
            </div>
          </section>

          <section>
            <div class="section-label">Workspace Todos (${ins.todos.length})</div>
            <div class="list-card" style="margin-bottom:8px;">
              ${ins.todos.length === 0 ? `
                <div style="padding:12px;font-size:12.5px;color:var(--ink-muted);">No todos in this workspace.</div>
              ` : ins.todos.map((t) => {
                const isDone = String(t.state || "").toLowerCase() === "done" || t.completed;
                return `
                  <div class="todo-item">
                    <button type="button" class="icon-btn" style="width:24px;height:24px;" data-todo-toggle="${escapeHtml(t.id)}" data-todo-next="${isDone ? "open" : "done"}">
                      ${isDone ? icon("check", 14) : `<span style="width:12px;height:12px;border-radius:3px;border:1.5px solid var(--ink-muted);display:inline-block;"></span>`}
                    </button>
                    <span class="todo-text ${isDone ? "done" : ""}">${escapeHtml(t.text || t.title || "")}</span>
                    <button type="button" class="icon-btn" style="width:24px;height:24px;" data-todo-delete="${escapeHtml(t.id)}">${icon("trash", 13)}</button>
                  </div>
                `;
              }).join("")}
            </div>
            <form id="todo-add-form" style="display:flex;gap:6px;">
              <input type="text" id="todo-add-input" class="input" style="height:32px;font-size:12.5px;" placeholder="Add a workspace todo..." />
              <button type="submit" class="btn btn-sm">Add</button>
            </form>
          </section>

          ${telem ? `
            <section>
              <div class="section-label">Session Telemetry</div>
              <div class="kv-grid">
                ${telem.model ? `<div class="kv-cell"><div class="kv-label">Model</div><div class="kv-val">${escapeHtml(telem.model)}</div></div>` : ""}
                ${telem.contextPercent ? `<div class="kv-cell"><div class="kv-label">Context</div><div class="kv-val">${escapeHtml(telem.contextPercent)}</div></div>` : ""}
                ${telem.speed ? `<div class="kv-cell"><div class="kv-label">Throughput</div><div class="kv-val">${escapeHtml(telem.speed)}</div></div>` : ""}
                ${telem.costSession ? `<div class="kv-cell"><div class="kv-label">Session Cost</div><div class="kv-val">${escapeHtml(telem.costSession)}</div></div>` : ""}
                ${telem.permissionMode ? `<div class="kv-cell"><div class="kv-label">Permissions</div><div class="kv-val">${escapeHtml(telem.permissionMode)}</div></div>` : ""}
              </div>
            </section>
          ` : ""}

          <section>
            <div class="section-label">Workspace Controls</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              <button type="button" class="btn btn-sm" data-ws-op="${ws.isPinned ? "unpin" : "pin"}">${icon("pin", 13)} ${ws.isPinned ? "Unpin" : "Pin"}</button>
              <button type="button" class="btn btn-sm" data-ws-op="${ws.hasUnread ? "mark-read" : "mark-unread"}">${ws.hasUnread ? "Mark Read" : "Mark Unread"}</button>
              <button type="button" class="btn btn-sm" data-rename-ws>Rename Workspace</button>
              <button type="button" class="btn btn-sm" data-rename-surface>Rename Tab</button>
            </div>
          </section>

          <section>
            <div class="section-label">Process & Lifecycle</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              <button type="button" class="btn btn-sm" data-surf-interrupt="soft">Interrupt (Esc)</button>
              <button type="button" class="btn btn-sm" data-surf-interrupt="hard">Hard Stop (Ctrl+C)</button>
              <button type="button" class="btn btn-sm" data-surf-op="hibernate">${icon("sleep", 13)} Hibernate</button>
              <button type="button" class="btn btn-sm" data-surf-op="wake">${icon("play", 13)} Wake</button>
            </div>
          </section>

          <section>
            <div class="section-label">Danger Zone</div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;">
              <button type="button" class="btn btn-danger btn-sm" data-surf-op="close">${icon("trash", 13)} Close Tab</button>
              <button type="button" class="btn btn-danger btn-sm" data-ws-op="close">${icon("trash", 13)} Close Workspace</button>
            </div>
          </section>
        </div>
      </aside>
    </div>
  `;
}

export function renderLightboxModal(src) {
  if (!src) return "";
  return `
    <div class="scrim center" data-close-modal>
      <img src="${escapeHtml(src)}" alt="Preview" class="lightbox-img" />
    </div>
  `;
}

function fmtLatVal(val, unit = "ms") {
  return val > 0 ? `${val}${unit}` : "—";
}

function fmtPair(stat, unit = "ms") {
  if (!stat || stat.count === 0) return "—";
  return `${stat.p50}${unit} / ${stat.p95}${unit}`;
}

export function renderAnalyticsModal(state) {
  const an = state.analytics || { loading: false, hours: 24, summary: null, error: "" };
  const s = an.summary;
  const lat = s?.latencies || {};
  const devEntries = s ? Object.entries(s.devices || {}) : [];

  return `
    <div class="scrim center" data-close-modal>
      <div class="modal-card modal-wide" role="dialog" aria-modal="true" aria-label="App Health & Analytics">
        <div class="modal-head">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="modal-title">App Health & Analytics</span>
            <span class="badge-chip">Local JSONL</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <div class="segmented">
              ${[6, 24, 168].map((h) => `
                <button type="button" class="seg-btn ${an.hours === h ? "active" : ""}" data-analytics-hours="${h}">${h === 168 ? "7d" : `${h}h`}</button>
              `).join("")}
            </div>
            <button type="button" class="icon-btn" data-close-modal aria-label="Close">${icon("x", 16)}</button>
          </div>
        </div>

        <div class="modal-body" style="gap:16px;">
          ${an.loading && !s ? `
            <div class="empty-state"><p>Loading telemetry summary…</p></div>
          ` : an.error ? `
            <div class="empty-state"><h3>Could not load analytics</h3><p>${escapeHtml(an.error)}</p></div>
          ` : !s ? `
            <div class="empty-state"><p>No telemetry recorded yet.</p></div>
          ` : `
            <div class="analytics-kpi-grid">
              <div class="analytics-kpi">
                <div class="analytics-kpi-label">Sessions</div>
                <div class="analytics-kpi-val tabular">${s.uniqueSessions}</div>
                <div class="analytics-kpi-sub">${s.totalEvents} events (${s.windowHours}h)</div>
              </div>
              <div class="analytics-kpi ${s.crashes.count > 0 ? "danger" : ""}">
                <div class="analytics-kpi-label">Possible Crashes</div>
                <div class="analytics-kpi-val tabular">${s.crashes.count}</div>
                <div class="analytics-kpi-sub">Unclean Safari / tab exits</div>
              </div>
              <div class="analytics-kpi ${s.errors.count > 0 ? "warn" : ""}">
                <div class="analytics-kpi-label">JS Errors</div>
                <div class="analytics-kpi-val tabular">${s.errors.count}</div>
                <div class="analytics-kpi-sub">${s.ws.disconnects} WS drops · ${s.ws.fallbackSyncs} fallbacks</div>
              </div>
              <div class="analytics-kpi">
                <div class="analytics-kpi-label">Send → Ack (p50/p95)</div>
                <div class="analytics-kpi-val tabular">${fmtPair(lat.sendToAckMs)}</div>
                <div class="analytics-kpi-sub">Live first: ${fmtPair(lat.sendToFirstUpdateMs)}</div>
              </div>
              <div class="analytics-kpi">
                <div class="analytics-kpi-label">Stream Render (p50/p95)</div>
                <div class="analytics-kpi-val tabular">${fmtPair(lat.streamRenderMs)}</div>
                <div class="analytics-kpi-sub">Max ${fmtLatVal(lat.streamRenderMs?.max)} · ${lat.frameStallMs?.count || 0} stalls</div>
              </div>
              <div class="analytics-kpi">
                <div class="analytics-kpi-label">Payload Size (p50/p95)</div>
                <div class="analytics-kpi-val tabular">${fmtPair(lat.payloadKB, " KB")}</div>
                <div class="analytics-kpi-sub">Max ${fmtLatVal(lat.payloadKB?.max, " KB")}</div>
              </div>
            </div>

            <section>
              <div class="section-label">Devices & Workflows</div>
              <div class="kv-grid">
                <div class="kv-cell">
                  <div class="kv-label">Devices</div>
                  <div class="kv-val">${escapeHtml(devEntries.map(([k, v]) => `${k}: ${v}`).join(", ") || "—")}</div>
                </div>
                <div class="kv-cell">
                  <div class="kv-label">Prompts</div>
                  <div class="kv-val tabular">${s.workflows.promptsSent} sent (${s.workflows.promptsFailed} failed)</div>
                </div>
                <div class="kv-cell">
                  <div class="kv-label">Navigation</div>
                  <div class="kv-val tabular">${s.workflows.surfaceSwitches} switches · ${s.workflows.loadEarlier} earlier · ${s.workflows.jumpToLatest} jump</div>
                </div>
                <div class="kv-cell">
                  <div class="kv-label">Done Latency (p50/p95)</div>
                  <div class="kv-val tabular">${fmtPair(lat.sendToDoneMs)}</div>
                </div>
              </div>
            </section>

            ${s.crashes.recent.length > 0 ? `
              <section>
                <div class="section-label">Recent Possible Crash Breadcrumbs</div>
                <div class="analytics-list">
                  ${s.crashes.recent.slice(0, 6).map((c) => `
                    <div class="analytics-row">
                      <span class="analytics-badge-err">CRASH</span>
                      <span class="mono" style="font-size:11.5px;">${escapeHtml(c.device || "?")} ${escapeHtml(c.viewport || "")}</span>
                      <span style="font-size:12px;color:var(--ink-secondary);">last=${escapeHtml(String(c.data?.lastAction || "?"))} · turns=${escapeHtml(String(c.data?.lastTurnCount ?? "?"))} · ${escapeHtml(String(c.data?.lastPayloadKB ?? "?"))} KB · ${escapeHtml(String(c.data?.lastRenderMs ?? "?"))} ms</span>
                      <span class="tabular" style="margin-left:auto;font-size:11px;color:var(--ink-muted);">${escapeHtml(formatRelativeTime(c.ts))}</span>
                    </div>
                  `).join("")}
                </div>
              </section>
            ` : ""}

            ${s.errors.top.length > 0 ? `
              <section>
                <div class="section-label">Top Client Errors</div>
                <div class="analytics-list">
                  ${s.errors.top.slice(0, 6).map((e) => `
                    <div class="analytics-row">
                      <span class="badge-chip tabular">${e.count}×</span>
                      <span class="mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(e.message)}</span>
                      <span class="tabular" style="margin-left:auto;font-size:11px;color:var(--ink-muted);">${escapeHtml(formatRelativeTime(e.lastSeen))}</span>
                    </div>
                  `).join("")}
                </div>
              </section>
            ` : ""}
          `}
        </div>

        <div class="modal-foot">
          <button type="button" class="btn btn-sm" data-analytics-clear>${icon("trash", 13)} Clear Log</button>
          <div style="display:flex;gap:8px;margin-left:auto;">
            <button type="button" class="btn btn-sm" data-analytics-copy>${icon("copy", 13)} Copy Report</button>
            <button type="button" class="btn btn-accent btn-sm" data-analytics-refresh>${icon("refresh", 13)} Refresh</button>
          </div>
        </div>
      </div>
    </div>
  `;
}
