# Radio bench

An app for two phones. It shows whom each one reaches and over what, carries notes and a file of 3 MB
between them, and measures what each radio takes from the battery.

```sh
cd apps/radio-bench
bunx expo run:android --variant release   # a phone on a cable, or an emulator
bunx expo run:ios --device --configuration Release
```

| Button              | What it does                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| Write a note        | It should be on the other phone within a second                                                   |
| Send a file of 3 MB | Its note goes over at once, the file when somebody waits for it                                   |
| Open the last file  | Now somebody waits: it comes over Bluetooth, and Wi-Fi is raised for it                           |
| Measure the radios  | About ten minutes for each, with the cable out. Android only: an iPhone tells no app what it uses |
| Read the battery    | What the phone's gauge says now                                                                   |

Everything it says begins with `BENCH`: `adb logcat | grep BENCH`.

Two Android emulators reach each other over Bluetooth, and not over Wi-Fi: start both on one machine,
from different AVDs.
