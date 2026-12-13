import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const login = "VuxSussy";
const assetDirectory = fileURLToPath(new URL("../assets/", import.meta.url));
const readmePath = fileURLToPath(new URL("../README.md", import.meta.url));
const number = new Intl.NumberFormat("en-US");
const portraitWidth = 48;
const portraitHeight = 29;
const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim();

const themes = {
  dark: {
    background: "#10151d", border: "#526c81", text: "#e9f0f7",
    muted: "#9aaabb", rule: "#566474", accent: "#78c4ff",
    portrait: ["#45945b", "#55af70", "#69c884", "#85db9a", "#a3e9a9"],
  },
  light: {
    background: "#f6f9fa", border: "#a3b8c8", text: "#203243",
    muted: "#4f6578", rule: "#8597a4", accent: "#17618f",
    portrait: ["#62966b", "#4d8359", "#397348", "#27633b", "#12542c"],
  },
};

async function github(path) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "vuxsussy-profile-neofetch" };
  const url = `https://api.github.com${path}`;
  const request = (requestHeaders) => fetch(url, {
    headers: requestHeaders,
    signal: AbortSignal.timeout(20_000),
  });
  let response = await request(token ? { ...headers, authorization: `Bearer ${token}` } : headers);
  // A repository-scoped Actions token may be denied on another public repository.
  if (token && [401, 403, 404].includes(response.status)) {
    await response.body?.cancel();
    response = await request(headers);
  }
  if (!response.ok) throw new Error(`GitHub REST ${path} returned HTTP ${response.status}.`);
  return response.json();
}

async function loadGitHubCalendar() {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      query: `query ($login: String!) {
        user(login: $login) {
          contributionsCollection {
            contributionCalendar {
              totalContributions
              weeks { contributionDays { date contributionCount } }
            }
          }
        }
      }`,
      variables: { login },
    }),
  });
  if (!response.ok) throw new Error(`GitHub GraphQL returned HTTP ${response.status}.`);
  const { data, errors } = await response.json();
  if (errors?.length || !data?.user) {
    throw new Error(`Could not load GitHub activity: ${errors?.map(({ message }) => message).join(", ") || "user missing"}.`);
  }
  const { contributionCalendar } = data.user.contributionsCollection;
  const days = contributionCalendar.weeks.flatMap(({ contributionDays }) => contributionDays);
  if (!days.length || days.reduce((total, day) => total + day.contributionCount, 0) !== contributionCalendar.totalContributions) {
    throw new Error("GitHub contribution calendar did not match its reported total.");
  }
  return days;
}

async function loadProfile() {
  const profile = await github(`/users/${login}`);
  const publicRepositories = [];
  let page = 1;
  let batch;
  do {
    batch = await github(`/users/${login}/repos?type=owner&per_page=100&page=${page}`);
    publicRepositories.push(...batch.filter(({ fork, private: isPrivate }) => !fork && !isPrivate));
    page += 1;
  } while (batch.length === 100);

  const repositories = [];
  for (let offset = 0; offset < publicRepositories.length; offset += 8) {
    const group = publicRepositories.slice(offset, offset + 8);
    const loaded = await Promise.all(group.map(async (repository) => ({
      stars: repository.stargazers_count,
      languages: await github(`/repos/${login}/${encodeURIComponent(repository.name)}/languages`),
    })));
    repositories.push(...loaded);
  }
  return { profile, repositories };
}

async function loadContributionDays() {
  const response = await fetch(`https://github.com/users/${login}/contributions`, {
    headers: { "accept-language": "en-US" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub contribution calendar returned HTTP ${response.status}.`);
  const html = await response.text();
  const counts = new Map();
  for (const [, id, value] of html.matchAll(/<tool-tip\b[^>]*\bfor="(contribution-day-component-[^"]+)"[^>]*>\s*(No|[\d,]+) contributions? on\b/g)) {
    counts.set(id, value === "No" ? 0 : Number(value.replaceAll(",", "")));
  }
  const days = [...html.matchAll(/<td\b[^>]*\bdata-date="\d{4}-\d{2}-\d{2}"[^>]*>/g)].map(([cell]) => ({
    date: /\bdata-date="([^"]+)"/.exec(cell)[1],
    contributionCount: counts.get(/\bid="([^"]+)"/.exec(cell)?.[1]),
  })).sort((a, b) => a.date.localeCompare(b.date));
  if (!days.length || days.some(({ contributionCount }) => !Number.isSafeInteger(contributionCount))) {
    throw new Error("Could not read the public GitHub contribution calendar.");
  }
  return days;
}

function summarizeContributions(days, today) {
  let contributions = 0;
  let activeDays = 0;
  let streak = 0;
  let longest = 0;
  for (const { date, contributionCount } of days) {
    contributions += contributionCount;
    if (contributionCount > 0) {
      activeDays += 1;
      streak += 1;
      longest = Math.max(streak, longest);
    } else if (date !== today) {
      // An unfinished day does not end a streak before midnight.
      streak = 0;
    }
  }
  return { contributions, activeDays, streak, longest };
}

function summarizeRepositories(repositories) {
  const bytesByLanguage = new Map();
  let stars = 0;
  for (const repository of repositories) {
    stars += repository.stars;
    for (const [name, size] of Object.entries(repository.languages)) {
      bytesByLanguage.set(name, (bytesByLanguage.get(name) ?? 0) + size);
    }
  }
  const languages = [...bytesByLanguage.entries()]
    .sort(([nameA, bytesA], [nameB, bytesB]) => bytesB - bytesA || nameA.localeCompare(nameB, "en"))
    .slice(0, 6);
  return { stars, languages, repos: repositories.length };
}

async function loadPortrait(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`GitHub avatar returned HTTP ${response.status}.`);
  const { data } = await sharp(Buffer.from(await response.arrayBuffer()))
    .resize(portraitWidth, portraitHeight, { fit: "cover" })
    .toColourspace("srgb")
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Clear the exterior pastel backdrop while retaining enclosed facial detail.
  const background = new Set();
  const queue = Array.from({ length: portraitWidth }, (_, x) => x);
  for (let i = 0; i < queue.length; i++) {
    const index = queue[i];
    const [r, g, b, a] = data.subarray(index * 4, index * 4 + 4);
    const low = Math.min(r, g, b);
    const spread = Math.max(r, g, b) - low;
    if (background.has(index) || (a > 32 && !(low > 117 && spread >= 11 && spread <= 96))) continue;
    background.add(index);
    const x = index % portraitWidth;
    if (x > 0) queue.push(index - 1);
    if (x < portraitWidth - 1) queue.push(index + 1);
    if (index >= portraitWidth) queue.push(index - portraitWidth);
    if (index < portraitWidth * (portraitHeight - 1)) queue.push(index + portraitWidth);
  }

  const ramp = ".,:;=+*#%@";
  return Array.from({ length: portraitHeight }, (_, y) =>
    Array.from({ length: portraitWidth }, (_, x) => {
      const index = y * portraitWidth + x;
      const [r, g, b, a] = data.subarray(index * 4, index * 4 + 4);
      if (a <= 32 || background.has(index)) return { glyph: " ", level: 0 };
      const brightness = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 256;
      return { glyph: ramp[Math.floor(brightness * ramp.length)], level: Math.floor(brightness * 5) };
    }),
  );
}

function xml(value) {
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  return String(value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/[&<>"']/g, (character) => entities[character]);
}

function clip(value, width) {
  const characters = Array.from(String(value).replace(/\s+/g, " ").trim());
  return characters.length > width ? `${characters.slice(0, width - 1).join("")}…` : characters.join("");
}

function wrapBio(bio, width) {
  return (bio?.trim() || "See my projects and activity on GitHub.").split(/\r?\n/).flatMap((paragraph) => {
    const lines = [];
    let line = "";
    for (const word of paragraph.trim().split(/\s+/)) {
      if (line && Array.from(`${line} ${word}`).length > width) {
        lines.push(line);
        line = "";
      }
      line = line ? `${line} ${clip(word, width)}` : clip(word, width);
    }
    if (line) lines.push(line);
    return lines;
  });
}

function uptime(createdAt, now) {
  const created = new Date(createdAt);
  const months = Math.max(0, (now.getUTCFullYear() - created.getUTCFullYear()) * 12
    + now.getUTCMonth() - created.getUTCMonth() - Number(now.getUTCDate() < created.getUTCDate()));
  const years = Math.floor(months / 12);
  const unit = (value, label) => `${value} ${label}${value === 1 ? "" : "s"}`;
  return (years ? [unit(years, "year"), months % 12 && unit(months % 12, "month")].filter(Boolean).join(", ")
    : unit(months, "month")) + " on GitHub";
}

function render(theme, profile, portrait, stats, now) {
  const width = 1120;
  const left = 33;
  const info = 450;
  const right = width - left;
  const characterWidth = 10.25;
  const bio = wrapBio(profile.bio, Math.floor((right - info) / characterWidth));
  const website = profile.blog?.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  const contactY = 322 + bio.length * 25;
  const statsY = contactY + 109;
  const footerY = Math.max(627, statsY + 154);
  const height = footerY + 26;
  const handle = `${profile.login.toLowerCase()}@github`;
  const group = (label, y) => `
    <text x="${info}" y="${y}" fill="${theme.accent}" font-weight="700">${xml(label)}</text>
    <path d="M${info + (Array.from(label).length + 1) * characterWidth} ${y - 5}H${right}" stroke="${theme.rule}"/>`;
  const row = (label, raw, y, start = info, end = right) => {
    const value = clip(raw, Math.floor((end - start) / characterWidth) - label.length - 4);
    const dotsStart = start + (label.length + 1.6) * characterWidth;
    const dotsEnd = end - (Array.from(value).length + 0.9) * characterWidth;
    return `
    <text x="${start}" y="${y}" fill="${theme.accent}">${xml(label)}:</text>
    ${dotsEnd > dotsStart ? `<path d="M${dotsStart} ${y - 4}H${dotsEnd}" stroke="${theme.muted}" stroke-width="2" stroke-dasharray="1 6" stroke-linecap="round"/>` : ""}
    <text x="${end}" y="${y}" text-anchor="end">${xml(value)}</text>`;
  };
  const pairs = [
    ["Repos", number.format(stats.repos), "Stars", number.format(stats.stars)],
    ["Followers", number.format(profile.followers), "Following", number.format(profile.following)],
    ["Contributions", number.format(stats.contributions), "Active days", number.format(stats.activeDays)],
    ["Streak", `${stats.streak}d`, "Best streak", `${stats.longest}d`],
  ];
  const art = portrait.map((line, index) => {
    const runs = [];
    for (const { glyph, level } of line) {
      const run = runs.at(-1);
      if (run?.level === level) run.text += glyph;
      else runs.push({ level, text: glyph });
    }
    return `<text x="${left}" y="${129 + index * 16}" xml:space="preserve">${runs.map(({ level, text }) =>
      `<tspan fill="${theme.portrait[level]}">${xml(text)}</tspan>`).join("")}</text>`;
  }).join("\n    ");
  const middle = (info + right) / 2;
  const prompt = `<tspan fill="${theme.accent}" font-weight="700">${xml(handle)}:~$</tspan>`;
  const name = profile.name || profile.login;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title description">
  <title id="title">${xml(name)}’s Neofetch profile</title>
  <desc id="description">Green ASCII avatar and GitHub profile for ${xml(profile.login)}. ${stats.contributions} contributions on ${stats.activeDays} active days in the last year.</desc>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="15" fill="${theme.background}" stroke="${theme.border}"/>
  <g fill="${theme.text}" font-family="Menlo, Consolas, Liberation Mono, monospace" font-size="17">
    <text x="${left}" y="45" xml:space="preserve">${prompt} neofetch</text>
    <g font-size="13">${art}</g>
    ${group(handle, 94)}
    ${row("Name", name, 123)}
    ${row("Role", "Design-minded developer · agent wrangler", 151)}
    ${row("Host", [profile.company, profile.location].filter(Boolean).join(" · ") || "GitHub", 179)}
    ${row("Uptime", uptime(profile.created_at, now), 207)}
    ${row("Languages", stats.languages.slice(0, 4).map(([name]) => name).join(", ") || "—", 235)}
    ${group("About", 282)}
    ${bio.map((line, index) => `<text x="${info}" y="${313 + index * 25}">${xml(line)}</text>`).join("\n    ")}
    ${group("Contact", contactY)}
    ${row("GitHub", `github.com/${profile.login}`, contactY + 30)}
    ${row("Website", website || "—", contactY + 58)}
    ${group("GitHub stats · 1 year of activity", statsY)}
    ${pairs.map(([labelA, valueA, labelB, valueB], index) => {
      const y = statsY + 30 + index * 27;
      return row(labelA, valueA, y, info, middle - 15) + row(labelB, valueB, y, middle + 15, right);
    }).join("")}
    <path d="M${middle} ${statsY + 14}v103" stroke="${theme.rule}"/>
    <text x="${left}" y="${footerY}" xml:space="preserve">${prompt} <tspan fill="${theme.accent}">▌</tspan></text>
  </g>
</svg>\n`.replace(/[ \t]+$/gm, "");
}

function renderNumbers(theme, { stars, contributions, activeDays, repos }) {
  const metrics = [
    { label: "Contributions · last year", value: contributions, x: 25, y: 84 },
    { label: "Active days · last year", value: activeDays, x: 210, y: 84 },
    { label: "Stars earned", value: stars, x: 25, y: 150 },
    { label: "Repositories", value: repos, x: 210, y: 150 },
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="378" height="190" viewBox="0 0 378 190" role="img" aria-labelledby="title description">
  <title id="title">GitHub in numbers</title>
  <desc id="description">${metrics.map(({ label, value }) => `${xml(label)}: ${number.format(value)}`).join(". ")}.</desc>
  <rect x="0.5" y="0.5" width="377" height="189" rx="14" fill="${theme.background}" stroke="${theme.border}"/>
  <path d="M25 49H353 M25 117H353 M189 60V173" fill="none" stroke="${theme.rule}" opacity="0.55"/>
  <g font-family="system-ui, sans-serif">
    <text x="25" y="33" fill="${theme.accent}" font-size="19" font-weight="700">GitHub in numbers</text>
    ${metrics.map(({ label, value, x, y }) => `<text x="${x}" y="${y}" fill="${theme.text}" font-size="25" font-weight="700">${number.format(value)}</text>
    <text x="${x}" y="${y + 19}" fill="${theme.muted}" font-size="13">${xml(label)}</text>`).join("\n    ")}
  </g>
</svg>\n`;
}

function renderStreak(theme, { contributions, streak, longest }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="760" height="175" viewBox="0 0 760 175" role="img" aria-labelledby="title description">
  <title id="title">GitHub contribution streaks</title>
  <desc id="description">${number.format(contributions)} contributions in the last year. Current streak: ${streak} days. Longest streak: ${longest} days.</desc>
  <rect x="0.5" y="0.5" width="759" height="174" rx="14" fill="${theme.background}" stroke="${theme.border}"/>
  <path d="M253 22v131 M507 22v131" stroke="${theme.rule}"/>
  <circle cx="380" cy="68" r="41" fill="none" stroke="${theme.accent}" stroke-width="4"/>
  <g font-family="system-ui, sans-serif" text-anchor="middle" fill="${theme.text}">
    <g font-size="28" font-weight="700">
      <text x="127" y="78">${number.format(contributions)}</text>
      <text x="380" y="78" fill="${theme.portrait[4]}">${number.format(streak)}</text>
      <text x="633" y="78">${number.format(longest)}</text>
    </g>
    <g font-size="14" font-weight="600">
      <text x="127" y="127">Total contributions</text>
      <text x="380" y="127" fill="${theme.portrait[4]}">Current streak</text>
      <text x="633" y="127">Longest streak</text>
    </g>
    <g font-size="12" fill="${theme.muted}">
      <text x="127" y="149">Last year</text>
      <text x="380" y="149">${streak === 1 ? "day" : "days"}</text>
      <text x="633" y="149">${longest === 1 ? "day" : "days"}</text>
    </g>
  </g>
</svg>\n`;
}

function renderLanguages(theme, { languages }) {
  const colors = ["#00a9f0", "#e44d26", "#3572a5", "#2b7489", "#e75083", "#7359b8"];
  const total = languages.reduce((sum, [, bytes]) => sum + bytes, 0);
  let x = 25;
  const entries = languages.map(([name, bytes], index) => {
    const share = bytes / total;
    const width = share * 328;
    const entry = { name, share, width, x, color: colors[index] };
    x += width;
    return entry;
  });
  const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
  const description = entries.map(({ name, share }) => `${xml(name)} ${percent.format(share)}`).join(", ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="378" height="190" viewBox="0 0 378 190" role="img" aria-labelledby="title description">
  <title id="title">Top repository languages</title>
  <desc id="description">${description || "No language data yet."}</desc>
  <rect x="0.5" y="0.5" width="377" height="189" rx="14" fill="${theme.background}" stroke="${theme.border}"/>
  <path d="M25 49H353" fill="none" stroke="${theme.rule}" opacity="0.55"/>
  <defs><clipPath id="bar"><rect x="25" y="65" width="328" height="10" rx="5"/></clipPath></defs>
  <g font-family="system-ui, sans-serif" font-size="13" fill="${theme.text}">
    <text x="25" y="33" fill="${theme.accent}" font-size="19" font-weight="700">Top repository languages</text>
    <g clip-path="url(#bar)">
      ${entries.map(({ x, width, color }) => `<rect x="${x}" y="65" width="${width}" height="10" fill="${color}"/>`).join("\n      ")}
    </g>
    ${entries.map(({ name, color, share }, index) => {
      const left = index < 3 ? 25 : 195;
      const y = 106 + (index % 3) * 24;
      return `<circle cx="${left + 4}" cy="${y - 4}" r="4" fill="${color}"/>
    <text x="${left + 15}" y="${y}">${xml(clip(name, 15))}</text>
    <text x="${left + 158}" y="${y}" fill="${theme.muted}" text-anchor="end">${percent.format(share)}</text>`;
    }).join("\n    ")}${entries.length ? "" : `\n    <text x="25" y="106" fill="${theme.muted}">No language data yet</text>`}
  </g>
</svg>\n`;
}

async function main() {
  const [{ profile, repositories }, days] = await Promise.all([
    loadProfile(),
    token ? loadGitHubCalendar() : loadContributionDays(),
  ]);
  const now = new Date();
  const avatar = new URL(profile.avatar_url);
  avatar.searchParams.set("s", "256");
  const portrait = await loadPortrait(avatar);
  const stats = {
    ...summarizeRepositories(repositories),
    ...summarizeContributions(days, days.at(-1).date),
  };
  const cards = Object.entries(themes).flatMap(([mode, theme]) => [
    [`neofetch-${mode}`, render(theme, profile, portrait, stats, now)],
    [`github-streak-${mode}`, renderStreak(theme, stats)],
    [`github-numbers-${mode}`, renderNumbers(theme, stats)],
    [`github-languages-${mode}`, renderLanguages(theme, stats)],
  ]);
  const readme = await readFile(readmePath, "utf8");
  let updatedReadme = readme;
  const retainedImages = new Set();
  const files = cards.map(([card, contents]) => {
    const version = createHash("sha256").update(contents).digest("hex").slice(0, 16);
    const name = `${card}-${version}.svg`;
    const image = new RegExp(
      `(src(?:set)?=")(?:\\./|https://raw\\.githubusercontent\\.com/VuxSussy/VuxSussy/refs/heads/main/)assets/(${card}(?:-[a-f0-9]{16})?\\.svg)(?:\\?v=[a-f0-9]+)?"`,
      "g",
    );
    retainedImages.add(name);
    updatedReadme = updatedReadme.replace(image, (_match, attribute, previousName) => {
      retainedImages.add(previousName);
      return `${attribute}./assets/${name}"`;
    });
    return [name, contents];
  });

  await mkdir(assetDirectory, { recursive: true });
  const staging = await mkdtemp(join(assetDirectory, ".neofetch-"));
  const stagedReadme = join(staging, "README.md");
  try {
    await Promise.all(files.map(([name, contents]) => writeFile(join(staging, name), contents)));
    if (updatedReadme !== readme) await writeFile(stagedReadme, updatedReadme);
    await Promise.all(files.map(([name]) => rename(join(staging, name), join(assetDirectory, name))));
    if (updatedReadme !== readme) {
      await rename(stagedReadme, readmePath);
      // Keep both snapshots available while GitHub refreshes the profile HTML.
      const assets = await readdir(assetDirectory);
      const generatedImage = /^(?:neofetch|github-streak|github-numbers|github-languages)-(?:dark|light)(?:-[a-f0-9]{16})?\.svg$/;
      const obsolete = assets.filter((name) => generatedImage.test(name) && !retainedImages.has(name));
      await Promise.all(obsolete.map((name) => rm(join(assetDirectory, name))));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(`Rendered ${files.map(([name]) => name).join(" and ")} for ${profile.login}.`);
}

main().catch((error) => {
  console.error(`Neofetch generation failed: ${error.message}`);
  process.exitCode = 1;
});
