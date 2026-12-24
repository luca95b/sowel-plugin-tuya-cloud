# sowel-plugin-tuya-cloud

Sowel integration for **Tuya / Smart Life** devices through the Tuya cloud, the way Home Assistant does
it: no developer account, a QR code scanned with the app. Made for plugs and thermostats.

For a Tuya device over the local network, without the cloud, see
[sowel-plugin-tuya](https://github.com/mchacher/sowel-plugin-tuya).

## Setup

Install it in Sowel from **Connections > Add > Personal sources**: `luca95b/sowel-plugin-tuya-cloud`.

1. Pair the devices with the Smart Life or Tuya Smart app, as usual.
2. In the app, note the **User Code**: Me > settings > Account and Security.
3. On a computer with Node.js 20 or later:

   ```bash
   git clone https://github.com/luca95b/sowel-plugin-tuya-cloud.git
   cd sowel-plugin-tuya-cloud
   npm install
   npm run login -- <user code>
   ```

   Scan the QR code with the app and confirm. The command prints a session code.

4. In Sowel, paste it in the **Session code** setting and start the integration.

The session code gives access to your devices: keep it private. Sowel renews it by itself, so the
one you pasted stops working elsewhere.

## What Sowel gets

- **Plugs**: on/off, and power, current and voltage when the plug measures them.
- **Thermostats**: temperature, setpoint, on/off, and the operating mode or the preset (`mode`).
- **Any other device**: its on/off, numeric and list values, as generic data.

Some thermostats declare a 0.1 °C step to Tuya but only apply 0.5 or 1. The plugin compares each
setpoint sent with the one the device settles on, and learns the real step at the first difference.
That first order is reported as not confirmed by Sowel; the next ones move by the right step.

Changes arrive live; everything is read again every ten minutes.

Many plugs send their power only now and then, and their energy every half hour. The energy is the
reliable figure: Sowel gets each increment (`energy`, Wh) at the half hour it covers. What a plug
measures while Sowel is off is lost. The power reads 0 W when the plug is off, and is unknown after it
is switched back on, until the plug measures again. Do not run a recipe that decides on the power
(appliance cycle, runtime guard, solar surplus) on such a plug.

## Limits

- The login uses the public client identifier of Home Assistant's integration: Tuya has no
  self-service way to get another one, and may close it.
- Lights' colours, cameras and Tuya scenes are not supported.
- A device renamed in the app keeps its first name in Sowel; rename it there.

## Development

`npm test`, `npm run build`.

## License

AGPL-3.0. The protocol is ported from
[tuya-device-sharing-sdk](https://github.com/tuya/tuya-device-sharing-sdk) (MIT, see
`THIRD-PARTY-NOTICES`). Not affiliated with Tuya or Home Assistant.
