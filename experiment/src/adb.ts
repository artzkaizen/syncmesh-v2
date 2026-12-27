import { homedir } from "node:os";

const ADB = `${homedir()}/Library/Android/sdk/platform-tools/adb`;
/** The app on the phones, and what it has to be allowed before it finds anybody. */
const APP = "dev.syncmesh.radiobench";
const ALLOWED = [
  "BLUETOOTH_SCAN",
  "BLUETOOTH_CONNECT",
  "BLUETOOTH_ADVERTISE",
  "NEARBY_WIFI_DEVICES",
  "ACCESS_FINE_LOCATION",
  "POST_NOTIFICATIONS",
];
/** How often a phone's clock is asked for, to keep the answer that came back fastest. */
const ASKED = 15;

/** What the computer's clock says, in milliseconds since 1970 and finer than one. */
export const clock = (): number => performance.timeOrigin + performance.now();

/** One phone on a cable, or an emulator, by its serial. */
export const openPhone = (serial: string) => {
  const adb = async (...said: readonly string[]): Promise<string> => {
    const ran = Bun.spawn([ADB, "-s", serial, ...said], { stderr: "ignore" });
    return new Response(ran.stdout).text();
  };
  const shell = (line: string): Promise<string> => adb("shell", line);
  return {
    serial,
    /** Ends the app and takes away all it kept, so that each run begins with nothing. */
    reset: async (): Promise<void> => {
      await shell(`am force-stop ${APP}; pm clear ${APP}`);
      for (const each of ALLOWED) await shell(`pm grant ${APP} android.permission.${each}`);
      await adb("logcat", "-G", "8M");
      await adb("logcat", "-c");
    },
    /**
     * By how many milliseconds the phone's clock is ahead of the computer's, and how far that may be
     * off. Asked over one shell that stays open, and the fastest answer of several is kept: the
     * phone read its clock somewhere between the question and the answer.
     */
    readClock: async (): Promise<{ readonly aheadMs: number; readonly withinMs: number }> => {
      const asking = Bun.spawn([ADB, "-s", serial, "shell"], { stdin: "pipe", stdout: "pipe" });
      const answers = asking.stdout.getReader();
      let best = { aheadMs: 0, withinMs: Infinity };
      for (let time = 0; time < ASKED; time += 1) {
        const asked = clock();
        void asking.stdin.write("echo $EPOCHREALTIME\n");
        await asking.stdin.flush();
        const { value } = await answers.read();
        const heard = clock();
        const there = Number(new TextDecoder().decode(value).trim().split("\n").at(-1)) * 1000;
        const withinMs = (heard - asked) / 2;
        if (Number.isFinite(there) && withinMs < best.withinMs)
          best = { aheadMs: there - (asked + heard) / 2, withinMs };
      }
      asking.kill();
      return best;
    },
    /** Opens the app with a link, which is how it is told what to do. */
    open: (link: string): Promise<string> =>
      shell(`am start -a android.intent.action.VIEW -d '${link}' ${APP}`),
    /**
     * Whether the phone gets to the computer, where the relay is. An emulator's network is sometimes
     * gone until its Wi-Fi was switched off and on, which is tried once.
     */
    reaches: async (host: string): Promise<boolean> => {
      const answers = async (): Promise<boolean> =>
        (await shell(`ping -c 1 -W 2 ${host}`)).includes("1 received");
      if (await answers()) return true;
      await shell("svc wifi disable; sleep 3; svc wifi enable; sleep 8");
      return answers();
    },
    bluetooth: (on: boolean): Promise<string> =>
      shell(`svc bluetooth ${on ? "enable" : "disable"}`),
    /** What the app said since it was reset: every line that begins with `mark`, without it. */
    read: async (mark: string): Promise<readonly string[]> =>
      (await adb("logcat", "-d", "-v", "raw", "-s", "ReactNativeJS:V"))
        .split("\n")
        .flatMap((line) => {
          const at = line.indexOf(mark);
          return at === -1 ? [] : [line.slice(at + mark.length).trim()];
        }),
  };
};
export type Phone = ReturnType<typeof openPhone>;
