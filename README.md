# Canon-Camera-Details-Wifi

A small local web app that connects a laptop to a Canon camera over Wi-Fi and shows what the camera reports about itself: model, firmware, serial number, battery, lens and storage. It uses whichever of these the camera offers:

- **CCAPI** (Camera Control API), an HTTP/JSON interface on newer bodies
- **EOS Utility mode** (PTP/IP), the remote control option on many Wi-Fi bodies
- **DLNA mode**, the "view on TV" option, which needs no pairing

It is a static page plus an optional Node.js proxy. There are no npm dependencies and no build step.

> **Status:** DLNA and EOS Utility modes are confirmed on one real camera, an EOS 760D. CCAPI mode has only been tested against simulated cameras. If you try it with a camera, please [send a compatibility report](#contributing-a-compatibility-report).

## What it does

- Finds the camera and reads its details automatically once both are on the same Wi-Fi (Local proxy mode). For CCAPI on a port other than 8080, or over HTTPS, enter the address once and the app remembers it.
- Shows the details the camera returns and marks endpoints it does not support.
- Tells you when newer body or lens firmware is known. See [Firmware notices](#firmware-notices).
- Shows the raw JSON, with copy and download buttons.
- Reads standard metadata from a JPG, CR3, CR2 or TIFF file in your browser.
- Runs in Demo mode without a camera.

## What it does not do

- Guarantee a shutter count. See [Shutter count](#shutter-count).
- Take pictures, change settings or update firmware. See [Proxy security](#proxy-security).
- Activate CCAPI on your camera.

## Quick start

You need [Node.js](https://nodejs.org/) 18 or later.

```sh
git clone https://github.com/thisizlefthanded/Canon-Camera-Details-Wifi.git
cd Canon-Camera-Details-Wifi
node server.js
```

Open <http://127.0.0.1:5178> and try **Demo** mode first. To use another port, set the `PORT` environment variable.

## Connect to a camera

### Which camera mode to use

| Camera mode | Pairing | What you can get |
| --- | --- | --- |
| Camera Control API (CCAPI) | Some bodies need a one-time activation | Model, serial number, firmware, battery, lens, storage |
| EOS Utility (Remote control) | Approve "Canon Camera Details" on the camera | Model, serial number, firmware, battery, lens, and a shutter counter on some bodies |
| DLNA (TV icon) | None | Model, plus serial number, firmware and lens from the newest JPEG on the card |

**EOS Utility:** register a *new* device on the camera. A saved connection looks for the computer it was paired with and shows "Connection target not found". Close EOS Utility and the Camera Connect app first. If the camera is not found, enter its IP address under **Connection settings**.

**DLNA:** leave the camera on its DLNA screen. The app finds it by itself. The photo values date from when that photo was taken.

### CCAPI

Clone the repository before you start: your laptop usually loses internet access while it is on the camera's Wi-Fi.

1. **Check that your body has CCAPI**, and whether it needs activation. See [docs/compatibility.md](docs/compatibility.md).
2. **Activate CCAPI if required.** Many bodies need a one-time activation with Canon's own tool, which is available through Canon's developer programme for your region. A firmware update may be needed too.
3. **Start the connection on the camera.** Look for **Camera Control API** in the network or communication menu. Menu names vary by body. You may be asked to set a camera name, ports, and a user name and password.
4. **Join the camera's Wi-Fi** from your laptop, using the network name and password shown on the camera. If the camera has joined your home network instead, stay on that network.
5. **Leave the app open in Local proxy mode.** It looks for the camera, connects and reads the details by itself. Confirm on the camera if it asks. If the camera sleeps or disconnects, the app starts looking again.
6. **If the camera is not found,** open **Connection settings** and enter the URL shown on the camera. `http://192.168.1.2:8080` is only a common default; the camera's screen is authoritative. The app remembers the last address that worked in this browser, but never the user name or password.

Your operating system may warn that the camera's network has no internet, or switch back to another network. Stay connected to the camera's network.

## Connection modes

| Mode | How it works | Use it when | Limits |
| --- | --- | --- | --- |
| **Local proxy** (recommended) | The browser talks to `server.js` on your laptop, which talks to the camera | You have a camera | Needs Node.js |
| **Direct browser** | The browser talks to the camera itself | You cannot run Node.js, or want to test your camera's browser support | Subject to CORS, mixed-content and certificate rules; often blocked |
| **Demo** | Simulated responses, no network | You want to explore the app or work on the UI | Not real camera data |

## Troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Direct mode fails, but the camera URL opens in a browser tab | **CORS:** the camera does not permit other pages to read its responses | Use Proxy mode |
| Direct mode is blocked on an `https://` copy of the app | **Mixed content:** an HTTPS page is calling an HTTP camera | Use the local copy at `http://127.0.0.1:5178` |
| Certificate warning or `TLS_UNTRUSTED` | The camera uses HTTPS with a certificate your computer does not trust | See [Certificates](#certificates) |
| `401` | User authentication is enabled on the camera | Enter the user name and password set on the camera, not your Canon account |
| Chrome asks for access to devices on your local network | **Local Network Access**, in Chrome 142 and later. It mainly affects a hosted copy of the app in Direct mode | Allow it, or run the app locally in Proxy mode. If you blocked it, change it in Chrome's site settings |
| `TIMEOUT` or `HOST_UNREACHABLE` | Wrong network, wrong address, or the camera is asleep | Check that the laptop is still on the camera's Wi-Fi, wake the camera, and turn off any VPN |
| `CONN_REFUSED` | Wrong port, or the CCAPI connection is not running | Compare the port with the camera's screen and restart the connection there |
| `404` on `/ccapi` | CCAPI is not activated or not supported, or the address belongs to another device | Check the address, then activation |
| Some fields are empty | The body does not offer those endpoints, or returned an error for them | Check the endpoint list and raw JSON |

### Certificates

In Proxy mode, an untrusted certificate is not accepted silently. The app shows its SHA-256 fingerprint and asks before continuing. If you accept, the proxy connects only when the camera presents that same certificate, and checks this before it sends any credentials. The choice is forgotten when you reload the page.

Accept only on a network you trust, such as the camera's own Wi-Fi, and compare the fingerprint with the camera if your body displays one. If the fingerprint later changes unexpectedly (`TLS_PIN_MISMATCH`), stop and find out why.

In Direct mode, the browser decides. You may need to open the camera URL in a tab and accept the warning first.

## Shutter count

**Model-dependent, best effort.** We found no publicly documented CCAPI endpoint for shutter count, and DLNA mode has none. In EOS Utility mode the app asks for Canon property `0xD1AC`, which [libgphoto2](https://github.com/gphoto/libgphoto2) names `ShutterCounter`. Many bodies do not offer it: our EOS 760D answered with an error, and a [libgphoto2 maintainer reports](https://github.com/gphoto/libgphoto2/issues/270) the same for the EOS 750D. We have not yet checked a value against a real camera.

The app searches the camera's responses for fields that look like a shutter counter. A match is shown as an unverified candidate, with its source. The app never estimates a count from file numbers, which can reset or roll over, or from the number of files on a card.

More detail: [shutter count notes](docs/compatibility.md#shutter-count-notes).

## Firmware notices

The app compares the camera's firmware with a small list in `lib/firmware.js`. The list is checked by hand and dated, because Canon has no public lookup service and a laptop on the camera's Wi-Fi has no internet. It currently covers the EOS 760D and its 18-55mm kit lens. Other models show "not checked", never "up to date". The installed lens version cannot be read.

To add a model, include a link to Canon's page and the date you checked it. The app never downloads or installs firmware.

## File inspection

Drop in a JPG, CR3, CR2 or TIFF file to read standard Exif tags such as model, lens, body serial number and exposure. The file is read in your browser and is **never uploaded**, not even to the local proxy.

CR3 support relies on community documentation of the format. Shutter count parsers for Canon's private MakerNote data are marked TODO and return no value, because we have no verified tag locations.

## Before you share raw JSON

**Remove the serial number, GUID and MAC address** before posting output or screenshots. They identify your camera. The app hides these three by default when you copy or download JSON; screenshots of the page still show them. Also check for owner names, network names and storage paths.

## Proxy security

The proxy exists only to pass read requests from this app to your camera.

- It listens on `127.0.0.1` only, so other devices cannot reach it.
- It checks the `Host` and `Origin` headers and requires a custom header, so other websites cannot use it.
- It connects only to private, link-local or loopback addresses, does not follow redirects, and limits response size.
- **CCAPI:** GET requests to `/ccapi` paths only.
- **DLNA:** reads the camera's description and card listing, then the first 256 KB of one photo. Listing is a UPnP `Browse` call, which is a read even though it is sent as a POST.
- **EOS Utility:** a fixed list of seven operations, in `proxy/eos-utility.js`. None can capture, delete, format or change a setting. The camera is put in remote mode while it is read, then switched back.
- It does not log credentials.

If the camera uses plain HTTP, traffic between laptop and camera is not encrypted beyond the Wi-Fi network's own protection. Other programs running on your laptop can also reach the proxy.

### Proxy API

| Request | Purpose |
| --- | --- |
| `GET /api/health` | App name and version |
| `GET /api/discover` | Look for cameras using SSDP and a few likely addresses. It does not scan the subnet |
| `GET /api/camera?target=<origin>&path=/ccapi/...` | Forward one CCAPI read request to the camera |
| `GET /api/eos?host=<ip>` | Read a camera in EOS Utility mode. Without `host`, tries addresses already seen and a few likely ones |
| `GET /api/dlna?location=<url>` | Read a camera in DLNA mode, using the address from `/api/discover` |

All except `/api/health` require the header `X-CCD-Proxy: 1`. For `/api/camera`, these headers are optional:

- `X-Camera-User` and `X-Camera-Password`, each URI-encoded
- `X-Camera-Cert-Pin`, a SHA-256 fingerprint in the form `AA:BB:...`

```sh
curl -H 'X-CCD-Proxy: 1' \
  'http://127.0.0.1:5178/api/camera?target=http://192.168.1.2:8080&path=/ccapi'
```

A reply from the camera keeps its status and body and adds `X-Camera-Response: 1`. Without that header, an error came from the proxy itself: `{"error":{"code","message","hint"}}`.

## Development

### Mock camera

```sh
npm run mock      # mock camera on http://127.0.0.1:8090
node server.js    # in a second terminal
```

Then connect to `http://127.0.0.1:8090`. Pass flags after `--`, for example `npm run mock -- --auth=digest`:

| Flag | Effect |
| --- | --- |
| `--auth=basic` or `--auth=digest` | Require a user name and password, which the mock prints when it starts |
| `--https` | Serve HTTPS with an untrusted certificate (needs the `openssl` command) |
| `--cors` | Allow cross-origin requests, to test Direct mode |
| `--port=<number>` | Use another port |

For EOS Utility mode, run `npm run mock:eos` and connect to `127.0.0.1` with port `9`. Nothing answers there, so the app falls back to EOS Utility.

### Tests

```sh
npm test
```

The tests need no camera and no `npm install`. CI runs them on Node.js 18, 20 and 22.

### Project layout

```text
index.html, styles.css, app.js   User interface
lib/ccapi.js                     CCAPI requests and response parsing
lib/demo.js                      Demo mode responses
lib/file-metadata.js             Exif and CR3 parsing
lib/firmware.js                  Newest known firmware, with sources
server.js                        Static file server, CCAPI proxy and discovery
proxy/                           EOS Utility (PTP/IP) and DLNA readers
dev/                             Mock cameras for development
test/                            Tests
docs/compatibility.md            Compatibility matrix and report template
```

## Contributing a compatibility report

Reports from real cameras are the most useful contribution, including ones where nothing worked. Copy the [report template](docs/compatibility.md#report-template) into a [new issue](https://github.com/thisizlefthanded/Canon-Camera-Details-Wifi/issues/new), or add a row to the matrix in a pull request:

| Model | Firmware tested | Connection | Device info | Battery | Lens | Shutter count | Tester / date |
| --- | --- | --- | --- | --- | --- | --- | --- |
| EOS ... | x.y.z | Wi-Fi AP, HTTP, Proxy | works / partial / fails | works / partial / fails | works / partial / fails | not reported / candidate / verified | name, YYYY-MM-DD |

For code changes, keep the project free of dependencies, and do not add endpoints or tag offsets without a source.

## Trademarks

This is an independent project. It is not affiliated with, endorsed by or supported by Canon Inc. Canon, EOS and PowerShot are trademarks of Canon Inc.

## License

[MIT](LICENSE)
