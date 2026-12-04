// What the written instructions ask the candidate to do by hand (guide section 9.7).
import { isDependencyFolder } from "../core/files.ts";
import { extOf, base, eachLine } from "../core/text.ts";
import type { Rule, Severity } from "../core/types.ts";

const INSTRUCTION_NAME = /^(readme|instructions?|setup|install(ation)?|getting[-_ ]?started|assignment|task|challenge|exercise|brief)/i;
const TEXT_EXT = new Set(["", "md", "mdx", "markdown", "txt", "rst", "adoc"]);

const DISABLE = /\b(disable|disabling|turn(ing)? off|deactivate|pause|bypass|whitelist|allowlist|add an exclusion)\b/gi;
const SECURITY_SOFTWARE = /\b(antivirus|anti-virus|anti virus|defender|firewall|gatekeeper|smartscreen|real-time protection|security software|endpoint protection|system integrity protection)\b/i;
const DISABLE_COMMAND = /\bSet-MpPreference\s+-Disable|\bAdd-MpPreference\s+-Exclusion|\bspctl\s+--master-disable\b|\bcsrutil\s+disable\b/i;
// "-ExecutionPolicy Bypass" on one command line is how every PowerShell installer
// is started, and "-Scope Process" lasts for one window. Changing the policy for
// the account or the machine is the request that matters.
const QUARANTINE = /\bxattr\s+-[a-z]*[cd][a-z]*\b|\bUnblock-File\b|\bSet-ExecutionPolicy\s+(-ExecutionPolicy\s+)?(Bypass|Unrestricted)\b(?!.{0,80}-Scope\s+Process)|\b(open|run) anyway\b/i;
// The button itself: 'click "Trust"', "select Yes, I trust the authors", "accept the trust prompt".
// "Choose your trust level" and "pick authors you trust" are about something else.
const CLICK_TRUST = /\b(click|select|choose|press|answer|hit|accept|tap)\s+(on\s+)?(the\s+)?["'“‘*`[(]{0,3}(yes,?\s+)?(i\s+)?trust\b|\ballow\b.{0,20}\bautomatic tasks\b/i;
const TRUST_PHRASE = /\btrust the authors\b|\btrust (this|the) (folder|workspace|project|repository|repo|window)\b|\b(disable|turn off|exit|leave)\s+restricted mode\b/i;
const WALLET = /\bconnect\s+(your\s+)?(crypto\s+|metamask\s+|phantom\s+|web3\s+)?wallet\b|\b(seed|recovery|secret|mnemonic)\s+phrase\b/i;
const SUPPLY = /\b(enter|paste|provide|add|put|set|export|insert|supply|fill in)\b/gi;
const PRIVATE_KEY = /\bprivate[ _-]?key\b/i;
/** Words that say the private key in question controls money, not a login or a token signature. */
const MONEY_CONTEXT = /\b(wallet|metamask|phantom|ethereum|solana|bitcoin|web3|mnemonic|blockchain|testnet|mainnet|defi|nft|crypto(currency)?|smart contracts?)\b/i;
// Only where a command starts: "Do not use sudo for this" is not a request.
const SUDO = /(^|[`$>;&|(:])\s*sudo\s+\S/;

export const README_PATTERNS: RegExp[] = [INSTRUCTION_NAME, DISABLE, SECURITY_SOFTWARE, DISABLE_COMMAND, QUARANTINE, CLICK_TRUST, TRUST_PHRASE, WALLET, SUPPLY, PRIVATE_KEY, MONEY_CONTEXT, SUDO];

function near(line: string, first: RegExp, second: RegExp, span: number): boolean {
  let tries = 0;
  for (const m of line.matchAll(first)) {
    if (second.test(line.slice(m.index, m.index + span))) return true;
    if (++tries >= 20) break;
  }
  return false;
}

interface Ask {
  key: string;
  severity: Severity;
  title: string;
  why: string;
  fix: string;
}

const ASKS: [(line: string, money: boolean) => boolean, Ask][] = [
  [(l) => DISABLE_COMMAND.test(l) || near(l, DISABLE, SECURITY_SOFTWARE, 90), { key: "security", severity: "high", title: "Instructions ask you to switch off security software", why: "No coding exercise needs your antivirus, firewall or system protection turned off. This is asked so that what runs next is not stopped.", fix: "Do not do it. Treat the request itself as the finding." }],
  [(l) => QUARANTINE.test(l), { key: "quarantine", severity: "high", title: "Instructions ask you to remove a download warning", why: "Your system marks downloaded files so it can warn you before they run. This step removes the mark or skips the warning.", fix: "Do not do it. Ask why the exercise cannot be run as source code." }],
  [(l) => TRUST_PHRASE.test(l) || CLICK_TRUST.test(l), { key: "trust", severity: "high", title: "Instructions tell you to click through a trust prompt", why: "The trust prompt is the one moment your editor or agent asks before running the project's own commands. Being told in advance to accept it defeats it.", fix: "Read the editor and agent findings in this report before trusting the folder." }],
  [(l, money) => WALLET.test(l) || (money && near(l, SUPPLY, PRIVATE_KEY, 90)), { key: "wallet", severity: "high", title: "Instructions ask for a wallet, private key or recovery phrase", why: "Code you have not read would be handed a key that controls money. Fake coding exercises are a common way such keys are taken.", fix: "Never use a real wallet or key. Use a throwaway test key with nothing in it, on a test network." }],
  [(l, money) => !money && near(l, SUPPLY, PRIVATE_KEY, 90), { key: "key", severity: "medium", title: "Instructions ask you to supply a private key", why: "Code you have not read would be handed that key and can copy it.", fix: "Generate a new key for this exercise only. Never reuse one that opens anything else." }],
  [(l) => SUDO.test(l), { key: "sudo", severity: "low", title: "Instructions ask you to run a command as administrator", why: "A command run with sudo can change anything on your computer.", fix: "Read the command, and check it installs only what it says." }],
];

export const readmeInstructions: Rule = {
  id: "run/readme-instructions",
  summary: "Written instructions that ask you to lower your guard",
  configPath: false,
  match: (p, e) => e.size < 2_000_000 && base(p).length < 120 && !isDependencyFolder(p) && INSTRUCTION_NAME.test(base(p)) && TEXT_EXT.has(extOf(p)),

  async check(file, emit) {
    const text = await file.text();
    const seen = new Set<string>();
    const money = MONEY_CONTEXT.test(text);
    eachLine(text, (line, lineNo) => {
      for (const [test, ask] of ASKS) {
        if (seen.has(ask.key) || !test(line, money)) continue;
        seen.add(ask.key);
        emit({ title: ask.title, severity: ask.severity, trigger: "manual", gate: "none", path: file.entry.path, line: lineNo, excerpt: line.trim(), why: ask.why, fix: ask.fix });
      }
      return seen.size < ASKS.length;
    });
  },
};
