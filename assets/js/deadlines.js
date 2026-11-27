/* AI conference deadlines: fetches the ccf-deadlines dataset in the browser,
   keeps the venues listed in _data/deadlines.yml, and renders live countdowns.
   Workshops come from _data/workshops.yml (embedded in the page). */
(function () {
    "use strict";

    const configEl = document.getElementById("dl-config");
    if (!configEl) {
        return;
    }
    const cfg = JSON.parse(configEl.textContent);
    const confBox = document.getElementById("dl-conferences");
    const wsBox = document.getElementById("dl-workshops");
    const nextBox = document.getElementById("dl-next");
    const syncedEl = document.getElementById("dl-synced");
    const statusEl = document.getElementById("dl-status");

    const CACHE_KEY = "dl-cache-v1";
    const CACHE_TTL = 6 * 60 * 60 * 1000; // re-fetch the dataset every 6 hours
    const DAY = 24 * 60 * 60 * 1000;
    const venueSignature = Object.keys(cfg.venues).sort().join(",");
    const topicLabel = {};
    cfg.topics.forEach((t) => {
        topicLabel[t.key] = t.label;
    });

    const state = {
        topics: new Set(),
        ranks: new Set(),
        archival: new Set(),
        query: "",
        showClosed: true,
    };
    let conferences = [];
    let workshops = [];
    let lastRaw = null;
    let loaded = false;

    /* ---------- helpers ---------- */

    function esc(value) {
        return String(value == null ? "" : value)
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function safeUrl(url) {
        return /^https?:\/\//i.test(String(url || "")) ? String(url) : "";
    }

    /* ---------- time zones ---------- */

    // Returns {fixed: minutes east of UTC} or {iana: "Area/City"}, plus a label.
    function resolveZone(tz) {
        const z = String(tz || "AoE").trim();
        if (/^aoe$/i.test(z)) {
            return { fixed: -12 * 60, label: "AoE" };
        }
        if (/^(utc|gmt|z)$/i.test(z)) {
            return { fixed: 0, label: "UTC" };
        }
        const m = z.match(/^(?:utc|gmt)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i);
        if (m) {
            const sign = m[1] === "-" ? -1 : 1;
            return { fixed: sign * (Number(m[2]) * 60 + Number(m[3] || 0)), label: z.toUpperCase().replace(/\s+/g, "") };
        }
        const aliases = {
            pt: "America/Los_Angeles", pst: "America/Los_Angeles", pdt: "America/Los_Angeles",
            et: "America/New_York", est: "America/New_York", edt: "America/New_York",
            cet: "Europe/Paris", cest: "Europe/Paris",
        };
        if (aliases[z.toLowerCase()]) {
            return { iana: aliases[z.toLowerCase()], label: z.toUpperCase() };
        }
        if (z.includes("/")) {
            try {
                new Intl.DateTimeFormat("en-US", { timeZone: z });
                return { iana: z, label: z };
            } catch (error) {
                /* unknown zone: fall through */
            }
        }
        return { fixed: -12 * 60, label: z + ", read as AoE" };
    }

    // Offset (ms) of an IANA zone from UTC at a given instant, DST-aware.
    function ianaOffset(zone, ms) {
        const parts = new Intl.DateTimeFormat("en-US", {
            timeZone: zone, hourCycle: "h23",
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", second: "2-digit",
        }).formatToParts(new Date(ms));
        const v = {};
        parts.forEach((p) => {
            v[p.type] = p.value;
        });
        return Date.UTC(+v.year, +v.month - 1, +v.day, +v.hour % 24, +v.minute, +v.second) - ms;
    }

    // "2026-09-25 23:59:59" in the given zone -> UTC milliseconds (null if not a date, e.g. "TBD").
    function toUtc(text, tz) {
        const m = String(text || "").match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
        if (!m) {
            return null;
        }
        // A bare date means the end of that day; a given time without seconds means :00.
        const wall = m[4]
            ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0)
            : Date.UTC(+m[1], +m[2] - 1, +m[3], 23, 59, 59);
        const zone = resolveZone(tz);
        if (zone.fixed !== undefined) {
            return wall - zone.fixed * 60000;
        }
        const guess = wall - ianaOffset(zone.iana, wall);
        return wall - ianaOffset(zone.iana, guess);
    }

    const dateFmt = new Intl.DateTimeFormat(undefined, {
        weekday: "short", year: "numeric", month: "short", day: "numeric",
        hour: "numeric", minute: "2-digit",
    });
    const shortFmt = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

    function countdown(ms) {
        if (ms <= 0) {
            return "Closed";
        }
        const s = Math.floor(ms / 1000);
        const d = Math.floor(s / 86400);
        const h = String(Math.floor((s % 86400) / 3600)).padStart(2, "0");
        const min = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
        const sec = String(s % 60).padStart(2, "0");
        return (d > 0 ? d + "d " : "") + h + "h " + min + "m " + sec + "s";
    }

    function timeAgo(ms) {
        const mins = Math.round((Date.now() - ms) / 60000);
        if (mins < 1) {
            return "just now";
        }
        if (mins < 60) {
            return mins + " min ago";
        }
        const hours = Math.round(mins / 60);
        return hours < 48 ? hours + " h ago" : shortFmt.format(new Date(ms));
    }

    /* ---------- data model ---------- */

    function makeRow(label, raw, tz) {
        return { label: label, raw: String(raw), tz: resolveZone(tz).label, at: toUtc(raw, tz) };
    }

    // Choose the edition whose next deadline is soonest; otherwise mark TBA or closed.
    function settle(item, editions, now) {
        let best = null;
        editions.forEach((ed) => {
            ed.rows.forEach((row) => {
                if (row.at !== null && row.at > now && (!best || row.at < best.row.at)) {
                    best = { ed: ed, row: row };
                }
            });
        });
        if (best) {
            item.status = "open";
            item.edition = best.ed;
            item.next = best.row;
            return item;
        }
        // No upcoming dated deadline. Show the NEAREST edition still waiting for dates
        // (e.g. MICCAI 2027 before 2028), ignoring stale undated entries older than the
        // last edition that had real dates. Otherwise the latest edition, as closed.
        const year = (ed) => Number(ed.year) || 0;
        const isUndated = (ed) => !ed.rows.length || ed.rows.some((r) => r.at === null);
        const lastDated = editions.filter((ed) => !isUndated(ed)).reduce((max, ed) => Math.max(max, year(ed)), -Infinity);
        const alreadyHeld = (ed) => ed.opensAt != null && ed.opensAt < now;
        const waiting = editions
            .filter((ed) => isUndated(ed) && year(ed) > lastDated && !alreadyHeld(ed))
            .sort((a, b) => year(a) - year(b));
        item.next = null;
        if (waiting.length) {
            item.status = "tba";
            item.edition = waiting[0];
        } else {
            item.status = "closed";
            item.edition = editions.reduce((a, b) => (year(b) >= year(a) ? b : a), editions[0]);
        }
        return item;
    }

    function buildConference(c, now) {
        const editions = (c.confs || []).map((e) => {
            const rows = [];
            const notes = [];
            (e.timeline || []).forEach((t) => {
                // Short comments name a round ("Cycle 1"); longer ones are notes shown under the dates.
                const comment = t.comment ? String(t.comment).trim() : "";
                const round = comment && comment.length <= 32 ? " · " + comment : "";
                if (comment && !round && !notes.includes(comment)) {
                    notes.push(comment);
                }
                if (t.abstract_deadline != null && String(t.abstract_deadline) !== String(t.deadline)) {
                    rows.push(makeRow("Abstract" + round, t.abstract_deadline, e.timezone));
                }
                if (t.deadline != null) {
                    rows.push(makeRow("Paper" + round, t.deadline, e.timezone));
                }
            });
            rows.sort((a, b) => (a.at || Infinity) - (b.at || Infinity));
            const opensAt = e.opening ? toUtc(e.opening, e.timezone) : null;
            return { year: e.year, link: e.link, date: e.date, place: e.place, rows: rows, notes: notes, opensAt: opensAt };
        });
        if (!editions.length) {
            return null;
        }
        return settle({
            kind: "conf",
            title: c.title,
            full: c.description || "",
            rank: (c.rank && c.rank.core) || "",
            topics: cfg.venues[c.title] || [],
        }, editions, now);
    }

    // true -> "yes", false -> "no", "both" -> both tracks offered, missing -> "unknown".
    function archivalKind(value) {
        const v = String(value).toLowerCase();
        if (v === "true" || v === "yes") {
            return "yes";
        }
        if (v === "false" || v === "no") {
            return "no";
        }
        return v === "both" ? "both" : "unknown";
    }
    const ARCHIVAL_BADGE = {
        yes: "Archival",
        no: "Non-archival",
        both: "Archival or non-archival",
        unknown: "Archival: see CFP",
    };

    function buildWorkshop(w, now) {
        const edition = {
            year: "",
            link: w.link,
            date: w.date,
            place: w.place,
            rows: w.deadline ? [makeRow("Paper", w.deadline, w.timezone)] : [],
            notes: w.note ? [String(w.note)] : [],
        };
        return settle({
            kind: "ws",
            title: w.short || w.name,
            full: w.short ? w.name : "",
            venue: w.venue || "",
            archival: archivalKind(w.archival),
            topics: Array.isArray(w.topics) ? w.topics : [],
        }, [edition], now);
    }

    function buildAll(raw) {
        const now = Date.now();
        const seen = new Set();
        // Rank filter first: some titles are shared (e.g. "FSE" is also Fast Software Encryption, CORE B).
        conferences = raw
            .filter((c) => cfg.venues[c.title] && cfg.ranks.includes(c.rank && c.rank.core))
            .filter((c) => !seen.has(c.title) && seen.add(c.title))
            .map((c) => buildConference(c, now))
            .filter(Boolean);
        workshops = (cfg.workshops || []).map((w) => buildWorkshop(w, now));
    }

    /* ---------- fetching ---------- */

    function readCache() {
        try {
            const cache = JSON.parse(localStorage.getItem(CACHE_KEY));
            return cache && cache.src === cfg.source && cache.sig === venueSignature ? cache : null;
        } catch (error) {
            return null;
        }
    }

    async function loadDataset() {
        const cache = readCache();
        if (cache && Date.now() - cache.t < CACHE_TTL) {
            return cache;
        }
        try {
            const res = await fetch(cfg.source, { cache: "no-cache" });
            if (!res.ok) {
                throw new Error("HTTP " + res.status);
            }
            const all = await res.json();
            const fresh = {
                t: Date.now(),
                src: cfg.source,
                sig: venueSignature,
                data: all.filter((c) => c && cfg.venues[c.title]),
            };
            try {
                localStorage.setItem(CACHE_KEY, JSON.stringify(fresh));
            } catch (error) {
                /* storage full or blocked: fine, just no cache */
            }
            return fresh;
        } catch (error) {
            if (cache) {
                cache.stale = true;
                return cache;
            }
            throw error;
        }
    }

    /* ---------- rendering ---------- */

    function matches(item) {
        if (item.kind === "ws" && item.status === "closed") {
            return false; // a past workshop call has no next edition to wait for
        }
        if (!state.showClosed && item.status !== "open") {
            return false;
        }
        if (state.topics.size && !item.topics.some((t) => state.topics.has(t))) {
            return false;
        }
        if (item.kind === "conf" && state.ranks.size && !state.ranks.has(item.rank)) {
            return false;
        }
        // "both" matches either chip; "unknown" only shows when no type chip is selected.
        if (item.kind === "ws" && state.archival.size
            && !(state.archival.has(item.archival) || (item.archival === "both" && state.archival.size > 0))) {
            return false;
        }
        if (state.query) {
            const ed = item.edition || {};
            const hay = [item.title, item.full, item.venue, ed.place, ed.year].join(" ").toLowerCase();
            if (!hay.includes(state.query)) {
                return false;
            }
        }
        return true;
    }

    function byUrgency(a, b) {
        const order = { open: 0, tba: 1, closed: 2 };
        if (order[a.status] !== order[b.status]) {
            return order[a.status] - order[b.status];
        }
        if (a.status === "open") {
            return a.next.at - b.next.at;
        }
        return a.title.localeCompare(b.title);
    }

    function cardHtml(item, now) {
        const ed = item.edition || { rows: [] };
        const link = safeUrl(ed.link);
        const name = item.title + (ed.year ? " " + ed.year : "");
        const left = item.status === "open" ? item.next.at - now : 0;
        const urgency = item.status !== "open" ? "" : left < DAY ? " dl-urgent" : left < 7 * DAY ? " dl-soon" : "";

        let badge = "";
        if (item.kind === "conf") {
            badge = '<span class="dl-rank' + (item.rank === "A*" ? " dl-rank-top" : "") + '" title="CORE rank">' + esc(item.rank) + "</span>";
        } else {
            badge = '<span class="dl-type dl-type-' + item.archival + '">' + ARCHIVAL_BADGE[item.archival] + "</span>";
        }

        let clock;
        if (item.status === "open") {
            clock = '<span class="dl-count" data-at="' + item.next.at + '">' + countdown(left) + "</span>"
                + '<span class="dl-count-label">until ' + esc(item.next.label.split(" · ")[0].toLowerCase()) + " deadline</span>";
        } else if (item.status === "tba") {
            clock = '<span class="dl-count dl-muted">TBA</span><span class="dl-count-label">dates not announced</span>';
        } else {
            clock = '<span class="dl-count dl-muted">Closed</span><span class="dl-count-label">next edition TBA</span>';
        }

        const meta = [item.venue, ed.place, ed.date].filter(Boolean).map(esc).join(' <span aria-hidden="true">·</span> ');

        const rows = ed.rows.map((r) => {
            const past = r.at !== null && r.at <= now;
            const when = r.at === null
                ? "<span>" + esc(r.raw) + "</span>"
                : '<time datetime="' + new Date(r.at).toISOString() + '" title="' + esc(r.raw + " " + r.tz) + '">' + esc(dateFmt.format(new Date(r.at))) + "</time>";
            const isNext = item.next === r;
            return '<li class="' + (past ? "dl-past" : "") + (isNext ? " dl-is-next" : "") + '"><span class="dl-row-label">' + esc(r.label) + "</span>" + when + "</li>";
        }).join("");

        const tags = item.topics.map((t) => '<li class="blog-tag">' + esc(topicLabel[t] || t) + "</li>").join("");

        return '<article class="dl-card dl-' + item.status + urgency + '">'
            + '<div class="dl-card-main">'
            + '<div class="dl-head"><h3 class="dl-name">' + (link ? '<a href="' + esc(link) + '" target="_blank" rel="noreferrer">' + esc(name) + "</a>" : esc(name)) + "</h3>" + badge + "</div>"
            + (item.full ? '<p class="dl-full">' + esc(item.full) + "</p>" : "")
            + (meta ? '<p class="dl-meta">' + meta + "</p>" : "")
            + (rows ? '<ul class="dl-rows">' + rows + "</ul>" : "")
            + (ed.notes || []).map((n) => '<p class="dl-note">' + esc(n) + "</p>").join("")
            + (tags ? '<ul class="tag-row">' + tags + "</ul>" : "")
            + "</div>"
            + '<div class="dl-clock">' + clock + "</div>"
            + "</article>";
    }

    function renderList(box, items, emptyText) {
        const now = Date.now();
        const shown = items.filter(matches).sort(byUrgency);
        box.innerHTML = shown.length
            ? shown.map((item) => cardHtml(item, now)).join("")
            : '<p class="dl-empty">' + esc(emptyText) + "</p>";
        return shown;
    }

    // Workshops are grouped by topic, in the order of `topics` in _data/deadlines.yml
    // (your priority order). A workshop sits under the first topic it lists, or, while
    // topic chips are selected, under the first of its topics that is selected.
    const topicOrder = cfg.topics.map((t) => t.key);
    function groupKey(item) {
        const pool = state.topics.size ? item.topics.filter((t) => state.topics.has(t)) : item.topics;
        const first = pool.find((t) => topicOrder.includes(t));
        return first ? topicOrder.indexOf(first) : topicOrder.length;
    }

    function renderGrouped(box, items, emptyText) {
        const now = Date.now();
        const shown = items.filter(matches).sort(byUrgency);
        if (!shown.length) {
            box.innerHTML = '<p class="dl-empty">' + esc(emptyText) + "</p>";
            return shown;
        }
        const groups = new Map();
        shown.forEach((item) => {
            const key = groupKey(item);
            if (!groups.has(key)) {
                groups.set(key, []);
            }
            groups.get(key).push(item);
        });
        box.innerHTML = Array.from(groups.keys()).sort((a, b) => a - b).map((key) => {
            const list = groups.get(key);
            const label = key < topicOrder.length ? cfg.topics[key].label : "Other";
            return '<h3 class="dl-group">' + esc(label) + ' <span class="dl-group-count">' + list.length + "</span></h3>"
                + list.map((item) => cardHtml(item, now)).join("");
        }).join("");
        return shown;
    }

    function renderNext(shownConfs, shownWs) {
        const body = nextBox.querySelector(".dl-next-body");
        const next = shownConfs.concat(shownWs).filter((i) => i.status === "open").sort(byUrgency)[0];
        if (!next) {
            body.textContent = "No upcoming deadline matches these filters.";
            return;
        }
        const ed = next.edition;
        body.innerHTML = "<strong>" + esc(next.title + (ed.year ? " " + ed.year : "")) + "</strong> "
            + esc(next.next.label.split(" · ")[0].toLowerCase()) + " deadline in "
            + '<span class="dl-count" data-at="' + next.next.at + '">' + countdown(next.next.at - Date.now()) + "</span>"
            + ' <span class="dl-next-date">(' + esc(dateFmt.format(new Date(next.next.at))) + ")</span>";
    }

    function render() {
        if (!loaded) {
            return;
        }
        const shownConfs = renderList(confBox, conferences, "No conference matches these filters.");
        const wsEmpty = workshops.length ? "No workshop matches these filters." : "No open workshop calls are listed right now.";
        const shownWs = renderGrouped(wsBox, workshops, wsEmpty);
        renderNext(shownConfs, shownWs);
        // Announced to screen readers on load and filter changes only, not every countdown tick.
        const open = shownConfs.filter((i) => i.status === "open").length;
        statusEl.textContent = "Showing " + shownConfs.length + " conferences (" + open + " open) and " + shownWs.length + " workshops.";
    }

    // One timer updates every countdown; when one hits zero, rebuild so its status moves on.
    function tick() {
        const now = Date.now();
        let expired = false;
        document.querySelectorAll(".dl-count[data-at]").forEach((el) => {
            const left = Number(el.dataset.at) - now;
            if (left <= 0) {
                expired = true;
            }
            el.textContent = countdown(left);
        });
        if (expired && lastRaw) {
            buildAll(lastRaw);
            render();
        }
    }

    /* ---------- controls ---------- */

    function hookChips(selector, attr, set) {
        document.querySelectorAll(selector).forEach((button) => {
            button.addEventListener("click", () => {
                const value = button.getAttribute(attr);
                if (set.has(value)) {
                    set.delete(value);
                } else {
                    set.add(value);
                }
                button.classList.toggle("active", set.has(value));
                button.setAttribute("aria-pressed", String(set.has(value)));
                render();
            });
        });
    }

    hookChips("[data-dl-topic]", "data-dl-topic", state.topics);
    hookChips("[data-dl-rank]", "data-dl-rank", state.ranks);
    hookChips("[data-dl-archival]", "data-dl-archival", state.archival);

    const search = document.getElementById("dl-search");
    if (search) {
        search.addEventListener("input", () => {
            state.query = search.value.trim().toLowerCase();
            render();
        });
    }
    const closedToggle = document.getElementById("dl-hide-closed");
    if (closedToggle) {
        closedToggle.addEventListener("change", () => {
            state.showClosed = !closedToggle.checked;
            render();
        });
    }

    // Tiles or list: pure CSS on the page wrapper, remembered per visitor.
    const pageEl = document.querySelector(".dl-page");
    const viewButtons = document.querySelectorAll("[data-dl-view]");
    function setView(view) {
        pageEl.classList.toggle("dl-view-tiles", view === "tiles");
        viewButtons.forEach((button) => {
            const on = button.dataset.dlView === view;
            button.classList.toggle("active", on);
            button.setAttribute("aria-pressed", String(on));
        });
    }
    viewButtons.forEach((button) => {
        button.addEventListener("click", () => {
            setView(button.dataset.dlView);
            try {
                localStorage.setItem("dl-view", button.dataset.dlView);
            } catch (error) {
                /* storage unavailable: choice lasts for this visit */
            }
        });
    });
    try {
        const saved = localStorage.getItem("dl-view");
        if (saved === "list" || saved === "tiles") {
            setView(saved);
        }
    } catch (error) {
        /* keep the default */
    }

    const tzEl = document.getElementById("dl-tz");
    try {
        tzEl.textContent = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
    } catch (error) {
        /* keep "local" */
    }

    /* ---------- start ---------- */

    loadDataset()
        .then((cache) => {
            lastRaw = cache.data;
            buildAll(lastRaw);
            loaded = true;
            render();
            syncedEl.textContent = cache.stale
                ? "The dataset could not be reached just now, so these dates were cached " + timeAgo(cache.t) + "."
                : "Dates last fetched " + timeAgo(cache.t) + ".";
            setInterval(tick, 1000);
        })
        .catch(() => {
            // Still show hand-maintained workshops if the dataset is unreachable.
            lastRaw = [];
            buildAll(lastRaw);
            loaded = true;
            render();
            confBox.innerHTML = '<p class="dl-empty">The conference dataset could not be loaded right now. Try again later, or see <a href="https://ccfddl.com/" target="_blank" rel="noreferrer">ccfddl.com</a> directly.</p>';
            setInterval(tick, 1000);
        });
})();
