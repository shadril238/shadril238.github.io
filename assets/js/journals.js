/* Top Q1 journals: field filter, search, minimum impact factor and sort.
   Every card is rendered by Jekyll, so the page is complete without this
   script; here we only show, hide and reorder what is already there. */
(function () {
    "use strict";

    const page = document.querySelector(".jr-page");
    if (!page) {
        return;
    }

    const groups = Array.from(page.querySelectorAll("[data-jr-group]"));
    const chips = Array.from(page.querySelectorAll("[data-jr-field]"));
    const search = document.getElementById("jr-search");
    const minInput = document.getElementById("jr-min");
    const sortSelect = document.getElementById("jr-sort");
    const statusEl = document.getElementById("jr-status");
    const emptyEl = document.getElementById("jr-empty");
    const fieldKeys = new Set(chips.map((chip) => chip.dataset.jrField));

    const state = { field: "all", query: "", minIf: 0, sort: "if-desc" };

    // Read each card once. A missing impact factor is null, not zero.
    const lists = groups.map((group) => {
        const list = group.querySelector(".jr-list");
        const cards = Array.from(list.querySelectorAll(".jr-card")).map((el, index) => {
            const jif = parseFloat(el.dataset.jif);
            return {
                el,
                index,
                jif: Number.isFinite(jif) ? jif : null,
                name: el.dataset.name || "",
                text: el.dataset.search || ""
            };
        });
        return { group, list, cards, count: group.querySelector("[data-jr-count]") };
    });

    const collator = new Intl.Collator(undefined, { sensitivity: "base" });

    function compare(a, b) {
        if (state.sort === "name") {
            return collator.compare(a.name, b.name) || a.index - b.index;
        }
        // Journals without a confirmed impact factor always go last.
        if (a.jif === null || b.jif === null) {
            if (a.jif === b.jif) {
                return collator.compare(a.name, b.name);
            }
            return a.jif === null ? 1 : -1;
        }
        const diff = state.sort === "if-asc" ? a.jif - b.jif : b.jif - a.jif;
        return diff || collator.compare(a.name, b.name);
    }

    function matches(card) {
        if (state.query && !card.text.includes(state.query)) {
            return false;
        }
        if (state.minIf > 0 && (card.jif === null || card.jif < state.minIf)) {
            return false;
        }
        return true;
    }

    function render() {
        const shown = new Set();
        let groupsShown = 0;

        lists.forEach(({ group, list, cards, count }) => {
            const inField = state.field === "all" || group.dataset.jrGroup === state.field;
            let visible = 0;

            cards.slice().sort(compare).forEach((card) => {
                const on = inField && matches(card);
                card.el.hidden = !on;
                if (on) {
                    visible += 1;
                    shown.add(card.name);
                }
                list.appendChild(card.el);
            });

            group.hidden = visible === 0;
            if (count) {
                count.textContent = String(visible);
            }
            if (visible > 0) {
                groupsShown += 1;
            }
        });

        emptyEl.hidden = shown.size > 0;
        statusEl.textContent = shown.size === 0
            ? "No journals match."
            : "Showing " + shown.size + (shown.size === 1 ? " journal" : " journals")
                + (groupsShown > 1 ? " across " + groupsShown + " fields." : ".");
    }

    function setField(field, updateUrl) {
        state.field = fieldKeys.has(field) ? field : "all";
        chips.forEach((chip) => {
            const on = chip.dataset.jrField === state.field;
            chip.classList.toggle("active", on);
            chip.setAttribute("aria-pressed", String(on));
        });
        if (updateUrl && window.history && history.replaceState) {
            const hash = state.field === "all" ? "" : "#" + state.field;
            history.replaceState(null, "", location.pathname + location.search + hash);
        }
        render();
    }

    chips.forEach((chip) => {
        chip.addEventListener("click", () => setField(chip.dataset.jrField, true));
    });

    if (search) {
        search.addEventListener("input", () => {
            state.query = search.value.trim().toLowerCase();
            render();
        });
    }

    if (minInput) {
        minInput.addEventListener("input", () => {
            const value = parseFloat(minInput.value);
            state.minIf = Number.isFinite(value) && value > 0 ? value : 0;
            render();
        });
    }

    if (sortSelect) {
        sortSelect.addEventListener("change", () => {
            state.sort = sortSelect.value;
            render();
        });
    }

    // A link such as /resources/journals/#nlp opens with that field selected.
    setField(decodeURIComponent(location.hash.slice(1)), false);
})();
