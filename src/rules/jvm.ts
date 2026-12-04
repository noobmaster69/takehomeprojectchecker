// JVM build-tool checks (guide section 9.6).
import { parseProperties } from "../core/keyvalue.ts";
import { under } from "../core/text.ts";
import type { Rule } from "../core/types.ts";

/** Hosts Gradle itself serves distributions from. */
const GRADLE_HOSTS = new Set(["services.gradle.org", "downloads.gradle.org"]);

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
      emit({
        title: address ? `Gradle itself is downloaded from ${address.hostname || "a local file"}` : "Gradle download address could not be read",
        severity: "critical",
        trigger: "install",
        gate: "none",
        path: file.entry.path,
        line: kv.line,
        excerpt: kv.value,
        why:
          "The first `./gradlew` command, or an IDE importing the project, downloads this file and runs it as the build tool. " +
          (plainHttp ? "The address is plain http, so the download can be swapped in transit." : "It does not come from Gradle's own download server."),
        fix: "Do not run ./gradlew or import the project into an IDE. Use a Gradle you installed yourself, or correct the address to services.gradle.org.",
      });
    }
  },
};
