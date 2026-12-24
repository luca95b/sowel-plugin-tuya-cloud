/** `npm run login -- <user code>`: shows the QR code to scan, then prints the session code. */

import { setTimeout as sleep } from "node:timers/promises";
import QRCode from "qrcode";
import { encodeSession, loginResult, requestQrToken } from "./tuya-client.js";

const WAIT_MS = 3 * 60_000;

const userCode = process.argv[2];
if (!userCode) {
  console.error("Usage: npm run login -- <user code>\n(app: Me > settings > Account and Security > User Code)");
  process.exit(1);
}

const token = await requestQrToken(userCode);
console.log(await QRCode.toString(`tuyaSmart--qrLogin?token=${token}`, { type: "terminal", small: true }));
console.log("Scan it with the Smart Life or Tuya Smart app, then confirm.");

const deadline = Date.now() + WAIT_MS;
let session = null;
while (!session && Date.now() < deadline) {
  await sleep(2_000);
  session = await loginResult(token, userCode);
}
if (!session) {
  console.error("Nobody confirmed the login in time. Run the command again.");
  process.exit(1);
}
console.log("\nSession code, to paste in Sowel. It gives access to your devices, keep it private:\n");
console.log(encodeSession(session));
