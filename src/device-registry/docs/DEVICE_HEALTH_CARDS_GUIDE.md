# How to Read the Device Health Cards

### Purpose

This guide explains the **Device Health** cards on the AirQo Vertex Home page: what each card counts, how the cards relate to each other, and how to quote the numbers correctly. It is written for anyone who reads or reports these numbers, including the communications team. No technical background is needed.

---

## The Five Cards

The Home page shows a **Total Devices** card and four status cards. Each device is in **exactly one** status card, so the four status cards always add up to the total.

Each status depends on two questions:

1. **Is the device still sending readings?**
2. **Do we have recent calibrated (quality-checked) data for it?** This applies to deployed, fixed-location devices. See [Mobile and not-yet-deployed devices](#mobile-and-not-yet-deployed-devices) below.

| Card                    | Is the device sending readings? | Do we have recent calibrated data? | In plain words                                                                    |
| ----------------------- | ------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------- |
| 🟢 **Operational**      | Yes                             | Yes                                | Working fully. Data is live and ready to use.                                     |
| 🔵 **Transmitting**     | Yes                             | Not yet                            | Sending readings, but our quality checks haven't finished on the latest data yet. |
| 🟡 **Data Available**   | No                              | Yes                                | Has gone quiet very recently. Its latest calibrated data can still be used.       |
| ⚪ **Not Transmitting** | No                              | No                                 | Offline. No recent data.                                                          |

### Mobile and not-yet-deployed devices

Mobile devices (for example, vehicle-mounted ones) and devices not yet deployed at a site are not checked for calibrated data. Their status is based only on whether they are sending readings:

- Sending readings → **Operational**
- Not sending → **Not Transmitting**

So for these devices, **Operational** means "sending readings". It does **not** mean calibrated data is available.

---

## Common Misreadings

| ❌ Misreading                                          | ✅ What it actually means                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| "Data Available: 0" means no device has data.          | It only counts devices that have just gone quiet. All **Operational** devices have data too.                                    |
| "Transmitting: 28" means only 28 devices are sending.  | **Operational** devices are sending as well. To get everything that's sending, add **Operational + Transmitting**.               |
| The cards overlap.                                     | They don't. Each device is counted once, and the four status cards add up to the total.                                         |

---

## Worked Example

| Card             | Count  |
| ---------------- | ------ |
| Operational      | 32     |
| Transmitting     | 28     |
| Data Available   | 0      |
| Not Transmitting | 0      |
| **Total**        | **60** |

Read this as:

- All **60** devices are sending readings (32 + 28).
- **32** are Operational: calibrated data is ready for the deployed ones, and the mobile or not-yet-deployed ones are sending readings.
- **0** are offline.

---

## Quick Guide for Reporting

| If you want to say…                     | Use                               |
| --------------------------------------- | --------------------------------- |
| How many devices are online             | **Operational + Transmitting**    |
| How many devices have recent data       | **Operational + Data Available** (for mobile and not-yet-deployed devices this is raw readings, not calibrated data) |
| How many devices need attention         | **Not Transmitting**              |
| How many devices are fully working      | **Operational**                   |

---

## Good to Know

- **The numbers refresh roughly every hour**, so a device can move between cards during the day. That is normal.
- **Clicking a card** opens the device list filtered to that status, so you can see exactly which devices it counts.
- **The card names may change** to make this clearer. This guide will be updated when they do.

---

## Getting More Information

- **How device status is tracked behind the scenes**: see [DEVICE_STATUS_EXECUTIVE_SUMMARY.md](./DEVICE_STATUS_EXECUTIVE_SUMMARY.md)

---

_Last Updated: December 15, 2026_
