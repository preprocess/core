// The bare live page for `preprocess serve`: a case list and one case, kept current by the server's streams.
import { createClient, type Subscription } from "@preprocess/server/client";
import type { CaseEvent, CaseRow, CaseView } from "@preprocess/core";

const params = new URLSearchParams(location.search);
const as = params.get("as") ?? localStorage.getItem("preprocess.as") ?? "me";
localStorage.setItem("preprocess.as", as);
const client = createClient({ as });
let current = params.get("case") ?? "";
const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const h = (tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  el.append(...kids);
  return el;
};
const short = (v: unknown, n = 160) => {
  const t = typeof v === "string" ? v : JSON.stringify(v);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

$("#who").textContent = as;
$<HTMLFormElement>("#as-form").onsubmit = (e) => {
  e.preventDefault();
  const v = $<HTMLInputElement>("#as-input").value.trim();
  if (v) location.search = `?as=${encodeURIComponent(v)}${current ? `&case=${current}` : ""}`;
};

// ---- list ----
let filter = params.get("filter") ?? "all";
let listSub: Subscription | undefined;
const renderList = (rows: CaseRow[]) => {
  const ul = $("#cases");
  ul.replaceChildren(
    ...rows.map((r) => {
      const li = h("li", { class: r.id === current ? "on" : "" }, h("b", {}, r.agent), " ", h("span", { class: `st ${r.status}` }, r.status + (r.waiting ? ` · ${r.waiting.reason}` : "")), h("div", { class: "id" }, `${r.id} · ${new Date(r.updatedAt).toLocaleTimeString()}`));
      li.onclick = () => open(r.id);
      return li;
    }),
  );
  if (!rows.length) ul.append(h("li", { class: "empty" }, "No cases"));
};
const followList = () => {
  listSub?.close();
  listSub = client.followList(filter === "mine" ? { waitingOn: "me" } : {}, renderList, (ok) => $("#list-conn").classList.toggle("off", !ok));
};
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-filter]")) {
  b.classList.toggle("on", b.dataset.filter === filter);
  b.onclick = () => {
    filter = b.dataset.filter!;
    for (const o of document.querySelectorAll("[data-filter]")) o.classList.toggle("on", o === b);
    followList();
  };
}
followList();

// ---- start ----
$<HTMLFormElement>("#start").onsubmit = async (e) => {
  e.preventDefault();
  const agent = $<HTMLSelectElement>("#agent").value;
  const meta = $<HTMLTextAreaElement>("#meta").value.trim();
  const fileInput = $<HTMLInputElement>("#files");
  const files = await Promise.all(
    [...(fileInput.files ?? [])].map(async (f) => ({ name: f.name, base64: btoa(String.fromCharCode(...new Uint8Array(await f.arrayBuffer()))) })),
  );
  try {
    const { id } = await client.startCase({ agent, metadata: meta ? JSON.parse(meta) : {}, files });
    open(id);
  } catch (err) {
    alert((err as Error).message);
  }
};
void fetch(`/agents?as=${encodeURIComponent(as)}`)
  .then((r) => r.json())
  .then((names: string[]) => $("#agent").replaceChildren(...names.map((n) => h("option", { value: n }, n))));

// ---- case ----
let caseSub: Subscription | undefined;
let view: CaseView | undefined;
const act = (fn: () => Promise<unknown>) => () => void fn().catch((err: Error) => alert(err.message));

function open(id: string) {
  current = id;
  history.replaceState(null, "", `?as=${encodeURIComponent(as)}&case=${id}`);
  caseSub?.close();
  view = undefined;
  $("#case").replaceChildren(h("p", { class: "muted" }, "Loading…"));
  caseSub = client.followCase(id, (v) => ((view = v), renderCase(v)), (ok) => $("#case-conn").classList.toggle("off", !ok));
  for (const li of document.querySelectorAll("#cases li")) li.classList.toggle("on", li.querySelector(".id")?.textContent?.startsWith(id) ?? false);
}

function eventLine(e: CaseEvent): HTMLElement | undefined {
  switch (e.type) {
    case "case.started":
      return h("div", { class: "ev sys" }, `Started by ${e.by.id}${e.files.length ? ` with ${e.files.join(", ")}` : ""}`);
    case "turn":
      return h("div", { class: "ev agent" }, ...(e.text.trim() ? [h("p", {}, e.text)] : []), ...e.toolCalls.map((c) => h("code", {}, `${c.name} ${short(c.arguments, 120)}`)));
    case "tool.result":
      return h("div", { class: `ev tool${e.isError ? " err" : ""}` }, `${e.name} → ${short(e.text, 200)}`);
    case "person.message":
      return h("div", { class: "ev person" }, h("b", {}, e.by.id), ` ${e.text}`);
    case "approval.requested":
      return h("div", { class: "ev sys" }, `${e.tool} ${short(e.arguments, 100)} asks for approval`);
    case "approval.answered":
      return h("div", { class: "ev sys" }, `${e.approve ? "Approved" : "Refused"} by ${e.by.id}`);
    case "signoff":
      return h("div", { class: "ev sys" }, `Signed off by ${e.by.id} (version ${e.version})`);
    case "person.called":
      return h("div", { class: "ev sys" }, `Calls ${short(e.to, 60)}: ${e.message}`);
    case "case.waiting":
      return h("div", { class: "ev sys" }, `Waits: ${e.reason}${e.detail ? ` · ${short(e.detail, 160)}` : ""}`);
    case "case.finished":
      return h("div", { class: "ev sys" }, "Finished");
    case "case.failed":
      return h("div", { class: "ev sys err" }, `Failed: ${e.reason}`);
    case "attempt.replaced":
      return h("div", { class: "ev sys" }, `Run again by ${e.by.id}`);
    default:
      return undefined;
  }
}

function renderCase(v: CaseView) {
  if (v.id !== current) return;
  const actions = h("div", { class: "actions" });
  for (const a of v.approvals) {
    actions.append(
      h("div", { class: "card" }, h("b", {}, a.tool), ` ${short(a.arguments, 100)}`, h("br"), button("Approve", act(() => client.answerApproval(v.id, a.id, true))), button("Refuse", act(() => client.answerApproval(v.id, a.id, false)))),
    );
  }
  if (v.waiting?.reason === "signoff") actions.append(h("div", { class: "card" }, `Sign off answers version ${v.answersVersion}? `, button("Sign off", act(() => client.signOff(v.id, v.answersVersion)))));
  if (v.waiting?.reason === "turn_limit") actions.append(button("Let it continue", act(() => client.continue(v.id))));
  if (v.status === "running") actions.append(button("Stop", act(() => client.stop(v.id))));
  if (v.status !== "replaced") actions.append(button("Run again", act(() => client.runAgain(v.id))));

  const answers = h("table", { class: "answers" });
  for (const [k, val] of Object.entries(v.answers)) {
    const problem = Object.entries(v.problems).filter(([p]) => p === k || p.startsWith(`${k}.`) || p.startsWith(`${k}[`));
    answers.append(h("tr", {}, h("th", {}, k), h("td", {}, val === null ? h("span", { class: "muted" }, "—") : short(val, 300), ...problem.map(([p, s]) => h("div", { class: "problem" }, `${p}: ${s.message}`)))));
  }

  const log = h("div", { class: "log" }, ...v.events.map(eventLine).filter((x): x is HTMLElement => x !== undefined));
  const msg = h("form", { class: "msg" }, h("input", { placeholder: "Message the agent", id: "msg-input" }), h("button", {}, "Send")) as HTMLFormElement;
  msg.onsubmit = (e) => {
    e.preventDefault();
    const input = msg.querySelector("input")!;
    const text = input.value.trim();
    if (text) void client.message(v.id, text).then(() => (input.value = ""), (err: Error) => alert(err.message));
  };

  const keep = document.activeElement?.id === "msg-input" ? ($<HTMLInputElement>("#msg-input").value) : undefined;
  $("#case").replaceChildren(
    h("div", { class: "head" }, h("h2", {}, `${v.agent} · ${v.id}`), h("span", { class: `st ${v.status}` }, v.status + (v.waiting ? ` · ${v.waiting.reason}` : "")), h("span", { class: "muted" }, ` attempt ${v.attempt}`)),
    ...(v.waiting?.detail ? [h("p", { class: "muted" }, v.waiting.detail)] : []),
    actions,
    h("h3", {}, `Answers · version ${v.answersVersion}`),
    answers,
    h("h3", {}, "Agent chat"),
    log,
    msg,
  );
  if (keep !== undefined) {
    const i = $<HTMLInputElement>("#msg-input");
    i.value = keep;
    i.focus();
  }
  log.scrollTop = log.scrollHeight;
}

function button(label: string, onclick: () => void) {
  const b = h("button", { type: "button" }, label) as HTMLButtonElement;
  b.onclick = onclick;
  return b;
}

if (current) open(current);
