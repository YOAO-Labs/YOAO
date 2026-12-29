import { execFileSync } from "node:child_process";
import { beforeEach, expect, it, vi } from "vitest";
import { buildThirdPartyNotices, inspectFfmpegLicense } from "./package-common.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
beforeEach(() => execFileSync.mockReset());

it.each(["gpl", "nonfree"])("blocks --enable-%s even if a build claims LGPL", (flag) => {
  execFileSync.mockReturnValueOnce(`ffmpeg version 9.1\nconfiguration: --enable-${flag}`);
  expect(inspectFfmpegLicense(process.execPath)).toMatchObject({
    compliantLgpl: false,
    reason: `ffmpeg_${flag}_enabled`,
  });
});

it("rejects an unconfirmed license even without GPL flags", () => {
  execFileSync.mockReturnValueOnce("ffprobe version 9.1").mockReturnValueOnce("");
  expect(inspectFfmpegLicense(process.execPath).compliantLgpl).toBe(false);
});

it.each([
  ["2.1", "LGPL-2.1-or-later"],
  ["3", "LGPL-3.0-or-later"],
])("reports the actual LGPL %s license and ships its text", (version, license) => {
  execFileSync
    .mockReturnValueOnce("ffprobe version 9.1\nconfiguration: --disable-gpl")
    .mockReturnValueOnce(
      `GNU Lesser General Public License as published by\nthe Free Software Foundation; either version ${version} of the License, or\n(at your option) any later version.`,
    );
  const ffprobe = inspectFfmpegLicense(process.execPath);
  expect(ffprobe).toMatchObject({ compliantLgpl: true, license, version: "9.1" });
  const notices = buildThirdPartyNotices("darwin", { components: { ffprobe } });
  expect(notices).toContain(`ffprobe: license=${license}`);
  expect(notices).toContain("GNU LESSER GENERAL PUBLIC LICENSE");
  if (version === "3") expect(notices).toContain("GNU GENERAL PUBLIC LICENSE");
});
