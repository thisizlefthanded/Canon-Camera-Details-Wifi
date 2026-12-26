# Compatibility

## Tested cameras

| Model | Firmware | Mode | Model name | Serial number | Lens | Battery | Shutter count | Tester / date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| EOS 760D (Rebel T6s) | 1.0.0 | DLNA | works | works, from newest photo | works, from newest photo | not offered | not offered | LEFTY, 2026-12-26 |
| EOS 760D (Rebel T6s) | 1.0.0 | EOS Utility | works | not checked | works | works | not reported: the camera rejects property `0xD1AC` with error `0x2002` | LEFTY, 2026-12-26 |

**No camera has been tested in CCAPI mode yet.** The CCAPI matrix below lists bodies that other sources associate with CCAPI. A listing is not a test result, and a missing body is not proof that it lacks CCAPI.

## Status legend

| Status | Meaning |
| --- | --- |
| untested | Nobody has reported a result |
| works | The data was returned and matches the camera |
| partial | Some data was missing or wrong; see the linked report |
| fails | The app could not read the data |
| not reported | Shutter count only: no counter field was found |
| candidate | Shutter count only: a possible field was found but not confirmed |
| verified | Shutter count only: the value rose by the expected amount after a known number of shots, and the report shows how |

## CCAPI matrix

| Model | CCAPI listed by | Activation | Firmware tested | Connection | Device info | Battery | Lens | Shutter count | Tester / date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| EOS-1D X Mark III | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R3 | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R5 | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R6 | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R6 Mark II | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R7 | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R8 | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R10 | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R50 | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R100 | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS RP | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS 90D | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS Kiss X10i (Rebel T8i / 850D) | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS Kiss X10 (Rebel SL3 / 250D) | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS Kiss M2 (M50 Mark II) | [1] | required | untested | untested | untested | untested | untested | untested | - |
| EOS M200 | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| PowerShot G5 X Mark II | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| PowerShot G7 X Mark III | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| PowerShot SX70 HS | [1] [3] | required | untested | untested | untested | untested | untested | untested | - |
| EOS R1 | [1] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| EOS R5 Mark II | [1] [2] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| EOS R6 Mark III | [1] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| EOS R6 V | [1] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| EOS R8 Mark II | [1] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| EOS R50 V | [1] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| PowerShot V10 | [1] | not listed as required | untested | untested | untested | untested | untested | untested | - |
| EOS M6 Mark II | [3] | unknown | untested | untested | untested | untested | untested | untested | - |

"Activation" summarises source 1. Regional names in brackets were added by us for convenience.

## Sources

These are sources for CCAPI support, not our tests. Checked December 2026.

1. [Canon Japan, API package](https://personal.canon.jp/product/camera/software/api-package) (Japanese) has two CCAPI lists: models subject to activation, and models not subject to it. We read the second list as "activation not required". The page adds that a firmware update may be needed.
2. [Canon EOS R5 Mark II manual, Camera Control API](https://cam.start.canon/id/C017/manual/html/UG-06_Network_0130.html) documents HTTP and HTTPS ports, user authentication, and the URL shown on the camera.
3. [camerahacks/canon-api](https://github.com/camerahacks/canon-api) is a third-party project. Its README abbreviates some names; we read "PowerShot G5 Mark II" as G5 X Mark II and "PowerShot G7 Mark III" as G7 X Mark III.

**Wired LAN:** [Canon Asia](https://asia.canon/en/campaign/developerresources/camera/cap) says only the EOS-1D X Mark III and EOS R3 can be controlled over wired LAN. That section is dated February 2022, so it does not cover later bodies. The EOS R5 Mark II manual mentions a wired option where wired LAN is available.

## Submit a report

1. Connect in Proxy mode if you can, and note which details appear.
2. Compare them with the camera's own menus.
3. **Remove the serial number, GUID and MAC address** from any JSON or screenshot. Check for owner names, network names and storage paths too.
4. Open a [new issue](https://github.com/thisizlefthanded/Canon-Camera-Details-Wifi/issues/new) with the template below, or edit the matrix in a pull request.

Failures and partial results are as useful as successes.

### Report template

```markdown
**Camera model:**
**Firmware:**
**CCAPI activation:** needed and done / not needed / unsure
**Connection:** camera's own Wi-Fi / same home network / wired LAN
**Protocol and authentication:** HTTP or HTTPS; none, or user name and password
**App mode:** Proxy / Direct
**Computer:** OS, browser and version, Node.js version
**App version or commit:**

| Area | Result (works / partial / fails) | Notes |
| --- | --- | --- |
| Device info | | |
| Battery | | |
| Lens | | |
| Storage | | |

**Shutter count:** not reported / candidate / verified
**If candidate or verified:** endpoint, field, and how you checked it

**Error codes or messages:**

**Raw JSON (serial number, GUID and MAC address removed):**

**Tester name for the matrix, and date:**
```

## Shutter count notes

- We found no publicly documented CCAPI endpoint that returns a shutter count.
- In EOS Utility mode, the EOS 760D sends 106 other properties but no shutter counter. A libgphoto2 maintainer reports that the EOS 750D [does not export one either](https://github.com/gphoto/libgphoto2/issues/270).
- Users on Canon's forums report that results differ by body and by the tool used to read them ([example thread](https://community.usa.canon.com/t5/EOS-DSLR-Mirrorless-Cameras/Finding-shutter-count-for-EOS-R-and-EOS-R10/m-p/509948)). Treat any single figure with caution.
- Do not infer a count from file numbers. Numbering can be reset, rolls over, and can continue from files already on a card.
- The number of files on a card is not a shutter count either.
- To test a candidate field, record its value, take a known number of mechanical-shutter shots, and read it again. Repeat after a power cycle. State the shutter mode, because electronic-shutter shots may be counted differently.
