// Runs inside the fake host "os": loads the real CCT extension and plays the part of the os session around it. The order of the events
// is that of os 1.4 (input, before_agent_start, agent_start, [turn_start, context_with_system, model, turn_end]..., agent_before_settle,
// agent_settled); an extension may continue a run by returning entries at turn_end or agent_before_settle.
export async function load({ extension, loader, session }, say) {
  const { tsImport } = await import(loader);
  const { default: install } = await tsImport(extension, import.meta.url);
  const handlers = new Map(), commands = new Map(), entries = [], transcript = [], starts = [];
  let running = false, aborted = false, model = { stopReason: "stop" }, resume = null;
  const ctx = {
    sessionManager: { getSessionId: () => session, getEntries: () => entries, buildSessionProjection: () => ({ messages: transcript }) },
    mode: "tui", isIdle: () => !running,
    ui: { setStatus: (key, value) => say({ kind: "os", event: "status", key, value }), notify: (text, level) => say({ kind: "os", event: "notify", text, level }) },
  };
  const fire = async (type, data = {}) => {
    const results = [];
    for (const handler of handlers.get(type) ?? []) { const result = await handler({ type, ...data }, ctx); if (result) results.push(result); }
    return results;
  };
  const custom = (message) => ({ role: "custom", customType: message.customType, content: message.content, display: message.display, details: message.details });
  // Entries of a boundary go into the transcript; says whether the run goes on.
  const boundary = async (type, data) => {
    let more = false;
    for (const result of await fire(type, { ...data, entries: [] })) { transcript.push(...(result.entries ?? []).map(custom)); more ||= !!result.continue; }
    return more;
  };

  async function run(trigger, first) {
    running = true; aborted = false;
    const before = await fire("before_agent_start", trigger === "user" ? { messageType: "user", prompt: first.content } : { messageType: "custom", message: first });
    transcript.push(first, ...before.filter((result) => result.message).map((result) => custom(result.message)));
    await fire("agent_start");
    for (let on = true; on;) {
      await fire("turn_start");
      await fire("context_with_system", { messages: structuredClone(transcript) });
      say({ kind: "os", event: "request", trigger, messages: transcript });   // What the model reads now.
      const reply = { ...model };
      if (reply.hold) await new Promise((ok) => { resume = ok; });
      const stopReason = aborted ? "aborted" : reply.stopReason, outcome = aborted ? "aborted" : stopReason === "error" ? "error" : "completed";
      const message = { role: "assistant", content: [], stopReason, errorMessage: reply.errorMessage };
      transcript.push(message);
      const more = await boundary("turn_end", { outcome, message, toolResults: [] });
      on = outcome === "completed" && (more || stopReason === "toolUse" || await boundary("agent_before_settle", { outcome }));
      if (outcome !== "completed") await boundary("agent_before_settle", { outcome });
      if (stopReason === "toolUse") model = { stopReason: "stop" };
    }
    running = false;
    await fire("agent_settled", { aborted });
    say({ kind: "os", event: "settled", trigger, aborted });
    const next = starts.shift();
    if (next) void run("extension", next);
  }

  install({
    on: (type, handler) => { handlers.set(type, [...handlers.get(type) ?? [], handler]); },
    sendMessage: (message, options) => { const start = custom(message); if (running || !options?.triggerTurn) transcript.push(start); else void run("extension", start); },
    retryTurn: async () => {
      if (running) return false;
      const last = transcript.findLastIndex((message) => message.role !== "assistant" || !["error", "aborted"].includes(message.stopReason));
      if (last < 0 || transcript[last].role === "assistant") return false;
      const [first] = transcript.splice(last);
      void run("extension", first);
      return true;
    },
    appendEntry: (customType, data) => { entries.push({ type: "custom", customType, data }); },
    registerMessageRenderer: () => {},
    registerCommand: (name, command) => { commands.set(name, command); },
    getActiveTools: () => ["cct", "cct_check_messages"],
  });
  await fire("session_start", { reason: "startup" });
  say({ kind: "os", event: "ready" });
  return {
    prompt(text) { void (async () => { await fire("input", { source: "interactive", text }); if (running) transcript.push({ role: "user", content: text }); else await run("user", { role: "user", content: text }); })(); },
    // The next answers of the model: {stopReason: "stop" | "toolUse" | "error", errorMessage?, hold?}. `hold` keeps the turn open until release().
    model(value) { model = value; },
    release() { model = { ...model, hold: false }; resume?.(); resume = null; },
    esc() { aborted = true; this.release(); },
    command({ name, args }) { commands.get(name)?.handler(args, ctx); },
    shutdown() { void fire("session_shutdown", { reason: "quit" }); },
  };
}
