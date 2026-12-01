/**
 * The versus lobby: room codes, connection states, and the match agreement.
 *
 * One screen with two halves of a conversation. Both players type (or paste)
 * the same room code; Trystero pairs them with no accounts and no server.
 * Whoever holds the lexicographically lower transport id is the host
 * (isHost): the host picks the map, mode and budget, the guest sees the
 * choice and presses Ready, and both sides go on to pick their armies on the
 * same validated VersusSetup (src/versus/app.ts takes it from there).
 */

import {
  VERSUS_BUDGETS,
  VERSUS_BUDGET_DEFAULT,
  VERSUS_MAPS,
  VERSUS_MODES,
  validateVersusSetup,
  type VersusSetup,
} from "../content/versus.ts";
import {
  connect,
  describeConnectPhase,
  makeRoomCode,
  normalizeRoomCode,
  MatchmakingError,
} from "../net/matchmaking.ts";
import { isHost, type Transport } from "../net/transport.ts";
import {
  answerPings,
  inputDelayForRtt,
  measureRtt,
  sendReady,
  sendSetup,
  waitForReady,
  waitForSetup,
} from "../net/session.ts";

export type LobbyMatch = {
  readonly transport: Transport;
  readonly setup: VersusSetup;
};

type Phase =
  | { readonly kind: "entry"; readonly error?: string }
  | { readonly kind: "connecting"; readonly code: string; readonly status?: string }
  | { readonly kind: "pick"; readonly code: string; readonly transport: Transport }
  | { readonly kind: "waiting-ready"; readonly code: string; readonly transport: Transport; readonly setup: VersusSetup }
  | { readonly kind: "guest-offer"; readonly code: string; readonly transport: Transport; readonly setup: VersusSetup };

export type LobbyOptions = {
  /** A line to show on the room-code screen, e.g. why the last match ended. */
  readonly notice?: string;
  /**
   * Join the room in the address bar straight away (a shared ?room= link).
   * Only on the first visit: after a match the player chooses again.
   */
  readonly autoJoin?: boolean;
};

/**
 * Show the lobby in `root`. Resolves nothing: `onMatch` fires once both
 * sides agreed and the armies should be picked. Returns a dispose that aborts
 * a pending connect and releases the screen.
 */
export function versusLobby(root: HTMLElement, onMatch: (match: LobbyMatch) => void, opts: LobbyOptions = {}): () => void {
  let phase: Phase = { kind: "entry", error: opts.notice };
  /** Round trip to the guest, once the host has measured it. */
  const measuredRtt = new WeakMap<Transport, number | null>();
  let dead = false;
  let attempt = 0;
  /** Set once the open transport belongs to the battle: dispose must then leave it open. */
  let handedOff = false;
  const handOff = (match: LobbyMatch): void => {
    handedOff = true;
    onMatch(match);
  };
  /** A shared ?room= link joins on load, but a failure or a cancel must land, not loop. */
  let autoJoined = opts.autoJoin === false;

  const render = (): void => {
    if (dead) return;
    root.replaceChildren();
    const wrap = document.createElement("div");
    wrap.className = "versus-lobby";
    const title = document.createElement("h1");
    title.className = "versus-title";
    title.textContent = "WAR";
    const tag = document.createElement("p");
    tag.className = "versus-tagline";
    tag.textContent = "Two commanders. One field. Pick your army and break theirs.";
    wrap.append(title, tag);
    if (phase.kind === "entry") entryScreen(wrap, phase.error);
    else if (phase.kind === "connecting") connectingScreen(wrap, phase.code, phase.status);
    else if (phase.kind === "pick") hostScreen(wrap, phase.code, phase.transport);
    else if (phase.kind === "waiting-ready") waitingScreen(wrap, phase.code, phase.setup);
    else guestScreen(wrap, phase.code, phase.transport, phase.setup);
    root.append(wrap);
  };

  const setPhase = (next: Phase): void => {
    phase = next;
    render();
  };

  /** Join the room behind a code: connect, then split into host / guest. */
  const join = async (rawCode: string): Promise<void> => {
    const code = normalizeRoomCode(rawCode);
    if (code.length === 0) {
      setPhase({ kind: "entry", error: "Type the room code first." });
      return;
    }
    const myAttempt = ++attempt;
    setPhase({ kind: "connecting", code });
    rememberRoom(code);
    let transport: Transport;
    try {
      transport = await connect(code, {
        onProgress: (p) => {
          if (!dead && myAttempt === attempt) setPhase({ kind: "connecting", code, status: describeConnectPhase(p) });
        },
      });
    } catch (err) {
      if (dead || myAttempt !== attempt) return;
      setPhase({ kind: "entry", error: describeConnectError(err) });
      return;
    }
    if (dead || myAttempt !== attempt) {
      transport.close();
      return;
    }
    transport.onClose(() => {
      if (!dead && settledTransport(transport)) setPhase({ kind: "entry", error: "The other player left." });
    });
    if (isHost(transport)) {
      answerPings(transport);
      // Time the link while the host picks the ground; the input delay the
      // match runs at comes from it (unknown -> the default).
      measureRtt(transport).then(
        (rtt) => {
          measuredRtt.set(transport, rtt);
        },
        () => {},
      );
      setPhase({ kind: "pick", code, transport });
    } else {
      // The guest learns the match from the host's setup message. The setup
      // listener subscribes first: the transport hands anything that arrived
      // before pairing to its first subscriber only.
      const setupArrived = waitForSetup(transport);
      answerPings(transport);
      let raw: unknown;
      try {
        raw = await setupArrived;
      } catch {
        if (!dead && myAttempt === attempt) setPhase({ kind: "entry", error: "Lost the host before the match arrived." });
        return;
      }
      if (dead || myAttempt !== attempt) {
        transport.close();
        return;
      }
      let setup: VersusSetup;
      try {
        setup = validateVersusSetup(raw);
      } catch {
        transport.close();
        setPhase({ kind: "entry", error: "The host sent a bad match. Ask them to make a new room." });
        return;
      }
      setPhase({ kind: "guest-offer", code, transport, setup });
    }
  };

  /** This transport is still the live one on screen. */
  const settledTransport = (transport: Transport): boolean =>
    (phase.kind === "pick" || phase.kind === "waiting-ready" || phase.kind === "guest-offer") &&
    phase.transport === transport;

  const entryScreen = (wrap: HTMLElement, error: string | undefined): void => {
    const p = document.createElement("p");
    p.className = "versus-help";
    p.textContent = "Share a room code with your opponent. One of you makes it, the other types it — no accounts, no servers.";
    const row = document.createElement("div");
    row.className = "versus-row";
    const input = document.createElement("input");
    input.className = "versus-code";
    input.maxLength = 8;
    input.placeholder = "CODE";
    input.autocapitalize = "characters";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = roomFromUrl() ?? "";
    const make = document.createElement("button");
    make.type = "button";
    make.textContent = "New code";
    make.addEventListener("click", () => {
      input.value = makeRoomCode();
      input.focus();
      input.select();
    });
    const go = document.createElement("button");
    go.type = "button";
    go.className = "versus-primary";
    go.textContent = "Join";
    const submit = (): void => {
      void join(input.value);
    };
    go.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    row.append(input, make, go);
    wrap.append(p, row);
    if (error) {
      const err = document.createElement("p");
      err.className = "versus-error";
      err.textContent = error;
      wrap.append(err);
    }
    const prefill = autoJoined ? null : roomFromUrl();
    if (prefill) {
      autoJoined = true;
      void join(prefill);
    }
  };

  const connectingScreen = (wrap: HTMLElement, code: string, status: string | undefined): void => {
    const p = document.createElement("p");
    p.className = "versus-help";
    p.textContent = "Room " + code + " — " + (status ?? "waiting for your opponent…");
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "Cancel";
    cancel.addEventListener("click", () => {
      attempt++;
      setPhase({ kind: "entry" });
    });
    wrap.append(p, cancel);
  };

  const hostScreen = (wrap: HTMLElement, code: string, transport: Transport): void => {
    const help = document.createElement("p");
    help.className = "versus-help";
    help.textContent = "Room " + code + " — your opponent is here. You are the host: pick the ground.";
    const mapSel = labeledSelect(wrap, "Map", VERSUS_MAPS.map((m) => ({ value: m.id, label: m.name, brief: m.brief })));
    const modeSel = labeledSelect(wrap, "Mode", VERSUS_MODES.map((m) => ({ value: m.id, label: m.name, brief: m.brief })));
    const budgetSel = labeledSelect(
      wrap,
      "Army",
      VERSUS_BUDGETS.map((b) => ({ value: String(b), label: b + " points a side", brief: "" })),
      String(VERSUS_BUDGET_DEFAULT),
    );
    const note = document.createElement("p");
    note.className = "versus-note";
    note.textContent = "Each side picks its own army from the same purse. Deployment zones mirror each other.";
    const start = document.createElement("button");
    start.type = "button";
    start.className = "versus-primary";
    start.textContent = "Start match";
    start.addEventListener("click", () => {
      const setup: VersusSetup = {
        mapId: mapSel.value,
        modeId: modeSel.value,
        seed: (crypto.getRandomValues(new Uint32Array(1))[0] as number) >>> 0,
        budget: Number(budgetSel.value),
        inputDelay: inputDelayForRtt(measuredRtt.get(transport) ?? null),
      };
      let valid: VersusSetup;
      try {
        valid = validateVersusSetup(setup);
      } catch {
        setPhase({ kind: "entry", error: "That match is not legal. Pick again." });
        transport.close();
        return;
      }
      try {
        sendSetup(transport, valid);
      } catch {
        setPhase({ kind: "entry", error: "Could not reach your opponent." });
        transport.close();
        return;
      }
      setPhase({ kind: "waiting-ready", code, transport, setup: valid });
      void waitForReady(transport).then(() => {
        if (!dead && settledTransport(transport)) handOff({ transport, setup: valid });
      });
    });
    wrap.append(help, note, start);
  };

  const waitingScreen = (wrap: HTMLElement, code: string, setup: VersusSetup): void => {
    const p = document.createElement("p");
    p.className = "versus-help";
    p.textContent = "Room " + code + " — match sent (" + describeSetup(setup) + "). Waiting for your opponent to ready up…";
    wrap.append(p);
  };

  const guestScreen = (wrap: HTMLElement, code: string, _transport: Transport, setup: VersusSetup): void => {
    const p = document.createElement("p");
    p.className = "versus-help";
    p.textContent = "Room " + code + " — the host offers " + describeSetup(setup) + ".";
    const note = document.createElement("p");
    note.className = "versus-note";
    note.textContent = "Each side picks its own " + setup.budget + "-point army next. Deployment zones mirror each other.";
    const ready = document.createElement("button");
    ready.type = "button";
    ready.className = "versus-primary";
    ready.textContent = "Ready";
    ready.addEventListener("click", () => {
      try {
        sendReady(_transport);
      } catch {
        setPhase({ kind: "entry", error: "Could not reach the host." });
        return;
      }
      handOff({ transport: _transport, setup });
    });
    wrap.append(p, note, ready);
  };

  render();
  return () => {
    dead = true;
    attempt++;
    if (!handedOff && (phase.kind === "pick" || phase.kind === "waiting-ready" || phase.kind === "guest-offer")) {
      try {
        phase.transport.close();
      } catch {
        /* already closed */
      }
    }
  };
}

function labeledSelect(
  wrap: HTMLElement,
  label: string,
  options: readonly { value: string; label: string; brief: string }[],
  initial?: string,
): HTMLSelectElement {
  const row = document.createElement("label");
  row.className = "versus-field";
  const name = document.createElement("span");
  name.textContent = label;
  const sel = document.createElement("select");
  for (const o of options) {
    const opt = document.createElement("option");
    opt.value = o.value;
    opt.textContent = o.label + (o.brief ? " — " + o.brief : "");
    sel.append(opt);
  }
  if (initial !== undefined) sel.value = initial;
  const show = document.createElement("div");
  show.className = "versus-note";
  const refresh = (): void => {
    const found = options.find((o) => o.value === sel.value);
    show.textContent = found?.brief ?? "";
  };
  sel.addEventListener("change", refresh);
  refresh();
  row.append(name, sel);
  wrap.append(row, show);
  return sel;
}

function describeSetup(setup: VersusSetup): string {
  const map = VERSUS_MAPS.find((m) => m.id === setup.mapId)?.name ?? setup.mapId;
  const mode = VERSUS_MODES.find((m) => m.id === setup.modeId)?.name ?? setup.modeId;
  return map + ", " + mode + ", " + setup.budget + " points";
}

function describeConnectError(err: unknown): string {
  // MatchmakingError messages are written for players (and tell "nobody
  // came" apart from "found them, but the networks would not connect").
  if (err instanceof MatchmakingError) return err.message;
  return "Could not connect. Try again.";
}

/** A shared link carries its room: ?room=CODE joins straight in. */
export function roomFromUrl(href = ""): string | null {
  const search = href || (typeof window === "undefined" ? "" : window.location.search);
  const match = /(?:^|[?&])room=([^&]*)/.exec(search);
  if (!match) return null;
  try {
    return normalizeRoomCode(decodeURIComponent(match[1]));
  } catch {
    return null;
  }
}

/** Remember the room in the address bar so it can be shared. */
export function rememberRoom(code: string): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("room", code);
    window.history.replaceState(null, "", url.toString());
  } catch {
    /* non-browser or odd URL: the room still works, it just is not shared */
  }
}
