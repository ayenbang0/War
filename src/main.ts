/**
 * Browser entry point: the versus product boots straight into the room-code
 * lobby (see src/app/versus-app.ts). The story/kingdom app is unreachable
 * from here but intact for its tests.
 */

import { startVersusApp } from "./app/versus-app.ts";

startVersusApp({ win: window, doc: document });
