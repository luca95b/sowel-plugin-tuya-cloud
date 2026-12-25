# sowel-plugin-tuya-cloud

Sowel integration for **Tuya / Smart Life** devices through the Tuya cloud. Made for plugs and
thermostats. You choose how to sign in: a QR code scanned with the app, or your own Tuya developer project.

For a Tuya device over the local network, without the cloud, see
[sowel-plugin-tuya](https://github.com/mchacher/sowel-plugin-tuya).

## Setup

Install it in Sowel from **Connections > Add > Personal sources**: `luca95b/sowel-plugin-tuya-cloud`.

Pair the devices with the Smart Life or Tuya Smart app, as usual. Then sign in one of these two ways.

| | QR code | Developer project |
| --- | --- | --- |
| Setup | Short | Longer: a Tuya developer account |
| Limit | Uses Home Assistant's identifier: Tuya may block it at any time | Free trial, to extend about every six months |
| Changes made in the app | Live | Within three minutes |
| Energy (`energy`, Wh) | Yes | No |

### With the QR code

1. In the app, note the **User Code**: Me > settings > Account and Security.
2. On a computer with Node.js 20 or later:

   ```bash
   git clone https://github.com/luca95b/sowel-plugin-tuya-cloud.git
   cd sowel-plugin-tuya-cloud
   npm install
   npm run login -- <user code>
   ```

   Scan the QR code with the app and confirm. The command prints a session code.

3. In Sowel, paste it in the **Session code** setting and start the integration.

The session code gives access to your devices: keep it private. Sowel renews it by itself, so the
one you pasted stops working elsewhere.

### With your own developer project

1. On [platform.tuya.com](https://platform.tuya.com), create an account, then a cloud project in the data
   center of your app account. Keep the **IoT Core** service it proposes.
2. In the project, **Devices > Link App Account**: scan the QR code with the app. Allow control of the
   devices, not only reading.
3. In Sowel, fill in **Access ID**, **Access Secret** and **Data center**, and start the integration. They
   win over a session code; empty them to go back to it.

When Tuya answers that the service has expired, extend the trial of IoT Core in the project. The trial
allows about 26,000 requests a month and the control of 10 devices; Sowel makes about 15,000, plus three
for each order.

## What Sowel gets

- **Plugs**: on/off, and power, current and voltage when the plug measures them.
- **Thermostats**: temperature, setpoint, on/off, and the operating mode or the preset (`mode`).
- **Any other device**: its on/off, numeric and list values, as generic data.

Some thermostats declare a 0.1 °C step to Tuya but only apply 0.5 or 1. The plugin compares each
setpoint sent with the one the device settles on, and learns the real step at the first difference.
That first order is reported as not confirmed by Sowel; the next ones move by the right step.

With the QR code, changes arrive live and everything is read again every ten minutes. With a developer
project, everything is read every three minutes and right after an order.

Many plugs send their power only now and then, and their energy every half hour. The energy is the
reliable figure: Sowel gets each increment (`energy`, Wh) at the half hour it covers. What a plug
measures while Sowel is off is lost. The power reads 0 W when the plug is off, and is unknown after it
is switched back on, until the plug measures again. Do not run a recipe that decides on the power
(appliance cycle, runtime guard, solar surplus) on such a plug.

## Limits

- With a developer project, Tuya sends no live message: a change made in the app or in another system
  shows in Sowel within three minutes, and an order is confirmed after one to ten seconds. Reading more
  often would use up the free trial. The plugs' energy is not counted: Tuya only gives the last
  increment, and two equal ones cannot be told apart. The QR code login has neither limit.
- The QR code login uses the public client identifier of Home Assistant's integration: Tuya has no
  self-service way to get another one, and may close it.
- Lights' colours, cameras and Tuya scenes are not supported.
- A device renamed in the app keeps its first name in Sowel; rename it there.

## Development

`npm test`, `npm run build`.

## License

AGPL-3.0. The protocol is ported from
[tuya-device-sharing-sdk](https://github.com/tuya/tuya-device-sharing-sdk) (MIT, see
`THIRD-PARTY-NOTICES`). Not affiliated with Tuya or Home Assistant.
