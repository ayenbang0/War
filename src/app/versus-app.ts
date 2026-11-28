/**
 * The versus product: lobby first, then the battle, nothing else.
 *
 * The story/kingdom entry points are not part of this product and are never
 * booted here -- but they are left in place, untouched, so their tests keep
 * passing. This file only owns the versus screen: the lobby in #home, then
 * a VersusBattle on the shared canvas, then back to the lobby.
 */

import { VersusBattle, type VersusEnv } from "./versus-battle.ts";
import { versusLobby, type LobbyMatch } from "../ui/versus-lobby.ts";

export type VersusAppEnv = {
  readonly win: Window;
  readonly doc: Document;
};

/** Boot the versus game on a page. main.ts calls this and nothing else. */
export function startVersusApp(env: VersusAppEnv): () => void {
  const canvas = env.doc.getElementById("stage");
  const hud = env.doc.getElementById("hud");
  const abilityRoot = env.doc.getElementById("abilities");
  const home = env.doc.getElementById("home");
  if (!(canvas instanceof HTMLCanvasElement) || !hud || !abilityRoot || !home) {
    throw new Error("versus: page is missing its stage, hud, abilities or home");
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("versus: no 2d context");
  const battleEnv: VersusEnv = { win: env.win, canvas, ctx, hud, abilityRoot };
  // Battle chrome (deploy bar, result and desync screens) lives here, above
  // the canvas and below nothing else.
  const chrome = env.doc.createElement("div");
  chrome.id = "versus";
  env.doc.body.append(chrome);

  let battle: VersusBattle | null = null;
  let disposeLobby: (() => void) | null = null;
  let gone = false;

  const showLobby = (): void => {
    if (gone) return;
    home.hidden = false;
    disposeLobby = versusLobby(home, (match: LobbyMatch) => openBattle(match));
  };

  const openBattle = (match: LobbyMatch): void => {
    if (gone) return;
    disposeLobby?.();
    disposeLobby = null;
    home.hidden = true;
    battle = new VersusBattle(battleEnv, match.transport, match.setup, chrome, () => {
      battle = null;
      showLobby();
    });
    battle.start();
  };

  showLobby();
  return () => {
    gone = true;
    disposeLobby?.();
    battle?.dispose();
    chrome.parentNode?.removeChild(chrome);
  };
}
