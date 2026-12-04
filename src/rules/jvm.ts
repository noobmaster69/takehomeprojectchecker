// JVM build-tool checks (guide section 9.6).
import { parseProperties } from "../core/keyvalue.ts";
import { under } from "../core/text.ts";
import type { Rule, Severity } from "../core/types.ts";

/** Hosts Gradle itself serves distributions from. */
const GRADLE_HOSTS = new Set(["services.gradle.org", "downloads.gradle.org"]);
/** Public mirrors of Gradle's own downloads. Listed, at low. */
const GRADLE_MIRRORS = ["https://cache-redirector.jetbrains.com/services.gradle.org/distributions/", "https://mirrors.cloud.tencent.com/gradle/", "https://mirrors.aliyun.com/gradle/", "https://mirrors.huaweicloud.com/gradle/"];
const IP_HOST = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]{2,45}\])$/i;
export const JVM_PATTERNS: RegExp[] = [IP_HOST];

export const gradleWrapper: Rule = {
  id: "install/gradle-wrapper",
  summary: "Gradle wrapper set to download the build tool from somewhere other than Gradle",
  match: (p) => under(p, "gradle/wrapper/gradle-wrapper.properties"),

  async check(file, emit) {
    // Read the way Java reads it: the key may be written with escapes.
    for (const kv of parseProperties(await file.text())) {
      if (kv.key !== "distributionUrl") continue;
      let address: URL | undefined;
      try {
        address = new URL(kv.value);
      } catch {
        // falls through: reported below
      }
      if (address && address.protocol === "https:" && GRADLE_HOSTS.has(address.hostname.toLowerCase())) continue;
      const plainHttp = address?.protocol === "http:";
      const mirror = GRADLE_MIRRORS.some((prefix) => kv.value.startsWith(prefix));
      // A company's own mirror is the honest reason for another host. Plain http
      // or a bare IP address is not how a company serves its build tool.
      const severity: Severity = mirror ? "low" : plainHttp || (address !== undefined && IP_HOST.test(address.hostname)) ? "critical" : "high";
      emit({
        title: address ? `Gradle itself is downloaded from ${address.hostname || "a local file"}` : "Gradle download address could not be read",
        severity,
        trigger: "install",
        gate: "none",
        path: file.entry.path,
        line: kv.line,
        excerpt: kv.value,
        why:
          "The first `./gradlew` command, or an IDE importing the project, downloads this file and runs it as the build tool. " +
          (mirror
            ? "The address is a public mirror of Gradle's own downloads."
            : plainHttp
              ? "The address is plain http, so the download can be swapped in transit."
              : "It does not come from Gradle's own download server."),
        fix: mirror
          ? "Nothing to do unless you would rather use Gradle's own server: change the address to services.gradle.org."
          : "Do not run ./gradlew or import the project into an IDE. Use a Gradle you installed yourself, or correct the address to services.gradle.org.",
      });
    }
  },
};
