/**
 * The versus product's controller: lobby, army picker, battle, rematch.
 *
 *   lobby   - room code, host picks the ground (src/ui/versus-lobby.ts);
 *   picking - each player builds an army from the purse (src/versus/picker.ts)
 *             and sends it; when both lists are in, the battle opens;
 *   battle  - deployment, then lockstep (src/app/versus-battle.ts);
 *   rematch - the host sends a new setup (round + 1, fresh seed), and both
 *             go back to the picker; the armies for the new match carry the
 *             new round as their epoch.
 *
 * The round in the setup IS the match epoch: both peers read it from the
 * same message, so they can never disagree about which match a message
 * belongs to. Armies are listened for early -- the next round's as soon as a
 * battle starts -- so a quick opponent's list is never missed.
 */

import { VersusBattle, type VersusBattleHooks, type VersusBattleOpts, type VersusEnv } from "../app/versus-battle.ts";
import { mountSettingsButton } from "../ui/settings-panel.ts";
import { versusLobby, type LobbyMatch } from "../ui/versus-lobby.ts";
import { DIFFICULTIES, type DifficultyId } from "../content/difficulty.ts";
import type { PracticeMatch } from "../content/practice.ts";
import { createPracticeLink, type PracticeLink } from "./practice.ts";
import {
  VERSUS_MAPS,
  VERSUS_MODES,
  suggestVersusArmy,
  validateVersusArmy,
  validateVersusSetup,
  type VersusSetup,
} from "../content/versus.ts";
import type { ArmyList } from "../content/army.ts";
import type { DoctrineId } from "../content/doctrines.ts";
import { sendArmy, sendSetup, waitForArmy } from "../net/session.ts";
import { isHost, type Transport, type Unsubscribe } from "../net/transport.ts";
import { mountPicker, type Picker } from "./picker.ts";

export type VersusAppEnv = {
  readonly win: Window;
  readonly doc: Document;
};

/** The part of a battle the controller uses. */
export interface VersusBattleLike {
  start(): void;
  dispose(keepTransport?: boolean): void;
  readonly over: boolean;
  setResultNote(text: string): void;
}

/**
 * The screens the controller drives. The page uses the real ones; the
 * headless check (tools/versus-app-check.ts) swaps in stand-ins to run two
 * controllers against each other without a browser.
 */
export type VersusAppDeps = {
  readonly lobby: typeof versusLobby;
  readonly picker: typeof mountPicker;
  readonly battle: (
    env: VersusEnv, transport: Transport, setup: VersusSetup, armies: readonly [ArmyList, ArmyList],
    root: HTMLElement, hooks: VersusBattleHooks, opts?: VersusBattleOpts,
  ) => VersusBattleLike;
};

const DEFAULT_DEPS: VersusAppDeps = {
  lobby: versusLobby,
  picker: mountPicker,
  battle: (env, transport, setup, armies, root, hooks, opts) =>
    new VersusBattle(env, transport, setup, armies, root, hooks, opts),
};
/** Map, mode and purse, in words. */
export function describeVersusSetup(setup: VersusSetup): string {
  const map = VERSUS_MAPS.find((m) => m.id === setup.mapId)?.name ?? setup.mapId;
  const mode = VERSUS_MODES.find((m) => m.id === setup.modeId)?.name ?? setup.modeId;
  return map + " · " + mode + " · " + setup.budget + " points";
}

type Stage = "lobby" | "picking" | "battle";

/** Boot the versus game on a page. main.ts calls this and nothing else. */
export function startVersusApp(env: VersusAppEnv, deps: VersusAppDeps = DEFAULT_DEPS): () => void {
  const { win, doc } = env;
  const canvas = doc.getElementById("stage");
  const hud = doc.getElementById("hud");
  const abilityRoot = doc.getElementById("abilities");
  const home = doc.getElementById("home");
  if (!(canvas instanceof HTMLCanvasElement) || !hud || !abilityRoot || !home) {
    throw new Error("versus: page is missing its stage, hud, abilities or home");
  }
  // The sky fills every pixel each frame, so the canvas can be opaque; that
  // lets the browser skip alpha compositing of the whole battlefield.
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("versus: no 2d context");
  const battleEnv: VersusEnv = { win, canvas, ctx, hud, abilityRoot };
  home.classList.add("versus-home");
  // Battle chrome (deploy bar, result and desync screens) lives here, above
  // the canvas and below nothing else.
  const chrome = doc.createElement("div");
  chrome.id = "versus";
  doc.body.append(chrome);

  let stage: Stage = "lobby";
  // The settings gear lives as long as the versus screen does.
  const unmountSettings = mountSettingsButton(doc.body);
  let gone = false;
  let disposeLobby: (() => void) | null = null;
  let firstLobby = true;

  // -- one match link (transport) at a time --------------------------------
  let transport: Transport | null = null;
  /** Practice: the bot link and the machine's presentation. Null online. */
  let practice: { difficulty: DifficultyId; name: string; link: PracticeLink } | null = null;
  let unsubs: Unsubscribe[] = [];
  /** The setup the current (or last) match was built from. */
  let setup: VersusSetup | null = null;
  /** The round the picker is picking for. May run ahead of `setup` on a guest's early rematch. */
  let pickingRound = 0;
  /** The host's rematch setup, arrived before this player pressed Rematch. */
  let pendingSetup: VersusSetup | null = null;
  /** Raw armies the opponent sent, by round. Validated only when used. */
  const theirArmies = new Map<number, unknown>();
  const listening = new Set<number>();
  /** Our own list per round, once sent. */
  const myArmies = new Map<number, ArmyList>();
  /** The last list this player picked: the starting point on a rematch. */
  let lastArmy: ArmyList | null = null;
  let picker: Picker | null = null;
  let battle: VersusBattleLike | null = null;

  const random32 = (): number =>
    ((win.crypto?.getRandomValues(new Uint32Array(1))[0] ?? Math.floor(Math.random() * 0x100000000)) >>> 0);

  // -- lobby -------------------------------------------------------------------

  const showLobby = (notice?: string): void => {
    if (gone) return;
    stage = "lobby";
    home.hidden = false;
    home.replaceChildren();
    const autoJoin = firstLobby && !notice;
    firstLobby = false;
    disposeLobby = deps.lobby(home, (match: LobbyMatch) => beginMatch(match), {
      notice, autoJoin, onPractice: (m: PracticeMatch) => beginPractice(m),
    });
  };

  /** Drop the link and everything on it, and go back to the room code. */
  const backToLobby = (notice?: string): void => {
    if (gone) return;
    picker?.dispose();
    picker = null;
    battle?.dispose();
    battle = null;
    dropLink();
    showLobby(notice);
  };

  const dropLink = (): void => {
    for (const u of unsubs) u();
    unsubs = [];
    const t = transport;
    transport = null;
    setup = null;
    pendingSetup = null;
    theirArmies.clear();
    listening.clear();
    myArmies.clear();
    lastArmy = null;
    // Stop the bot first: its sessions detach before the link closes, so no
    // "opponent left" chrome can fire for a peer that never leaves.
    practice?.link.dispose();
    practice = null;
    try {
      t?.close();
    } catch {
      /* already closed */
    }
  };

  // -- the link ----------------------------------------------------------------

  const beginMatch = (match: LobbyMatch): void => {
    if (gone) return;
    disposeLobby?.();
    disposeLobby = null;
    dropLink();
    transport = match.transport;
    setup = validateVersusSetup(match.setup);
    attachTransport();
  };

  /**
   * Practice: open a bot link and run the match on it exactly like an online
   * one -- same picker, deployment, battle, result and rematch path. The
   * human is always the host (seat 0); the bot answers on the other end.
   */
  const beginPractice = (match: PracticeMatch): void => {
    if (gone) return;
    disposeLobby?.();
    disposeLobby = null;
    dropLink();
    const validated = validateVersusSetup(match.setup);
    if (!Object.prototype.hasOwnProperty.call(DIFFICULTIES, match.difficulty)) {
      showLobby("That practice difficulty is unknown. Pick another.");
      return;
    }
    practice = {
      difficulty: match.difficulty,
      name: DIFFICULTIES[match.difficulty].name,
      link: createPracticeLink(validated, { difficulty: match.difficulty }),
    };
    transport = practice.link.human;
    setup = validated;
    attachTransport();
  };

  /** Subscribe the match-level protocol on the current transport and pick. */
  const attachTransport = (): void => {
    const agreed = setup;
    const t = transport;
    if (!agreed || !t) return;
    unsubs.push(
      t.onMessage((msg) => {
        if (t !== transport || msg.t !== "setup" || isHost(t)) return;
        onRematchSetup(msg.setup);
      }),
      t.onClose(() => {
        if (t !== transport) return;
        onPeerGone();
      }),
    );
    enterPicking(agreed, agreed.round ?? 0);
  };

  /** Listen for the opponent's list for a round, once. Safe to call early. */
  const expectArmy = (round: number): void => {
    const t = transport;
    if (!t || listening.has(round)) return;
    listening.add(round);
    waitForArmy(t, round).then(
      (raw) => {
        if (t !== transport || gone) return;
        theirArmies.set(round, raw);
        // Our opponent picked for the next match while we are still on the result.
        if (stage === "battle" && battle?.over && setup && round === (setup.round ?? 0) + 1) {
          battle.setResultNote(practice
            ? "The machine commander wants a rematch and has picked an army."
            : "Your opponent wants a rematch and has picked an army.");
        }
        tryStart();
      },
      () => {
        /* The link closed; onPeerGone deals with it. */
      },
    );
  };

  const onPeerGone = (): void => {
    if (gone) return;
    if (stage === "picking") {
      backToLobby("Your opponent left.");
    } else if (stage === "battle" && battle?.over) {
      battle.setResultNote("Your opponent left.");
    }
    // Mid-battle the sessions report the loss themselves (opponent-left screen).
  };

  /** Guest: the host's setup for the next round. */
  const onRematchSetup = (raw: unknown): void => {
    let next: VersusSetup;
    try {
      next = validateVersusSetup(raw);
    } catch {
      backToLobby("The host sent a bad rematch.");
      return;
    }
    const current = setup?.round ?? 0;
    if ((next.round ?? 0) <= current) return; // an old or repeated setup
    if (setup && next.budget !== setup.budget) {
      backToLobby("The host changed the rules for the rematch. Make a new room.");
      return;
    }
    if (stage === "picking" && picker && pickingRound === next.round) {
      // We pressed Rematch first and are already picking: now we know the ground.
      setup = next;
      pendingSetup = null;
      picker.setTitle(describeVersusSetup(next));
      if (!myArmies.has(pickingRound)) picker.setStatus("");
      tryStart();
      return;
    }
    pendingSetup = next;
    if (stage === "battle" && battle?.over) {
      battle.setResultNote("Your opponent wants a rematch. Press Rematch to pick your army.");
    }
  };

  // -- picking -----------------------------------------------------------------

  /**
   * Open the picker for `round`. `known` is that round's setup, or null when a
   * guest pressed Rematch before the host's new setup came in (the purse is
   * the same; only the ground is not known yet).
   */
  const enterPicking = (known: VersusSetup | null, round: number): void => {
    if (gone || !transport) return;
    const base = known ?? setup;
    if (!base) return;
    stage = "picking";
    pickingRound = round;
    if (known) setup = known;
    battle?.dispose(true);
    battle = null;
    picker?.dispose();
    home.hidden = false;
    home.replaceChildren();
    hud.textContent = "";
    expectArmy(round);
    const suggest = (doctrine: DoctrineId): ArmyList => suggestVersusArmy(base, doctrine);
    picker = deps.picker({
      root: home,
      win,
      budget: base.budget,
      initial: lastArmy ?? suggest("maneuver"),
      suggest,
      title: known ? describeVersusSetup(known) : "Rematch · " + base.budget + " points · waiting for the host to start it",
      onReady: (army) => onPicked(round, army),
      onLeave: () => backToLobby(),
    });
  };

  const onPicked = (round: number, army: ArmyList): void => {
    const t = transport;
    if (!t || gone || round !== pickingRound) return;
    const purse = (setup ?? null)?.budget;
    try {
      // The picker only offers legal lists; this is the line nothing crosses.
      validateVersusArmy(army, purse ?? 0);
    } catch (err) {
      picker?.dispose();
      picker = null;
      enterPicking(setup && (setup.round ?? 0) === round ? setup : null, round);
      (picker as Picker | null)?.setStatus(err instanceof Error ? err.message : "That army breaks the rules.");
      return;
    }
    lastArmy = army;
    myArmies.set(round, army);
    try {
      unsubs.push(sendArmy(t, round, army));
    } catch {
      backToLobby("Lost the connection to your opponent.");
      return;
    }
    tryStart();
  };

  /** Open the battle once the round's setup and both armies are in. */
  const tryStart = (): void => {
    if (gone || stage !== "picking" || !transport || !picker || !setup) return;
    const round = pickingRound;
    if ((setup.round ?? 0) !== round) {
      if (myArmies.has(round)) picker.setStatus("Waiting for the host to start the rematch…");
      return;
    }
    const mine = myArmies.get(round);
    if (!mine) return;
    if (!theirArmies.has(round)) {
      picker.setStatus(practice ? "The machine commander is mustering its companies…" : "Waiting for your opponent to pick…");
      return;
    }
    let theirs: ArmyList;
    try {
      theirs = validateVersusArmy(theirArmies.get(round), setup.budget);
    } catch (err) {
      console.error("versus: opponent's army refused:", err);
      backToLobby("Your opponent's army broke the rules, so the match was called off.");
      return;
    }
    startBattle(setup, mine, theirs);
  };

  // -- battle ------------------------------------------------------------------

  const startBattle = (agreed: VersusSetup, mine: ArmyList, theirs: ArmyList): void => {
    const t = transport;
    if (!t) return;
    picker?.dispose();
    picker = null;
    home.hidden = true;
    home.replaceChildren();
    stage = "battle";
    const me = isHost(t) ? 0 : 1;
    const armies: [ArmyList, ArmyList] = me === 0 ? [mine, theirs] : [theirs, mine];
    const round = agreed.round ?? 0;
    try {
      battle = deps.battle(battleEnv, t, agreed, armies, chrome, {
        onRematch: () => rematch(),
        onExit: () => {
          battle = null;
          backToLobby();
        },
      }, practice ? { difficulty: practice.difficulty, aiPlayers: [1], practiceName: practice.name } : undefined);
      battle.start();
    } catch (err) {
      console.error("versus: could not open the battle:", err);
      backToLobby("The battle could not be built. Try a new room.");
      return;
    }
    // The opponent may pick for a rematch before we are off the result screen.
    expectArmy(round + 1);
  };

  const rematch = (): void => {
    const t = transport;
    if (gone || !t || !setup) return;
    if (t.state === "closed") {
      backToLobby("Your opponent left.");
      return;
    }
    const nextRound = (setup.round ?? 0) + 1;
    if (isHost(t)) {
      const next = validateVersusSetup({ ...setup, seed: random32(), round: nextRound });
      try {
        sendSetup(t, next);
      } catch {
        backToLobby("Lost the connection to your opponent.");
        return;
      }
      enterPicking(next, nextRound);
    } else if (pendingSetup && pendingSetup.round === nextRound) {
      const next = pendingSetup;
      pendingSetup = null;
      enterPicking(next, nextRound);
    } else {
      enterPicking(null, nextRound);
    }
  };

  showLobby();
  return () => {
    gone = true;
    disposeLobby?.();
    picker?.dispose();
    battle?.dispose();
    dropLink();
    chrome.parentNode?.removeChild(chrome);
    unmountSettings();
  };
}
