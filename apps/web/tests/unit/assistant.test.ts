import { describe, expect, it } from "vitest";
import type { TextStreamPart, ToolSet } from "ai";
import { ReplyGuard, readyLength } from "@/lib/server/assistant/guard";
import { historyFrom, isDoseQuestion, sessionTitle, streamAnswerOf } from "@/lib/server/assistant/chat";
import { assistantTools } from "@/lib/server/assistant/tools";
import { isTrustedHealthUrl } from "@/lib/server/tinyfish/sources";

type Part = TextStreamPart<ToolSet>;

/** Runs text deltas (and a finish) through the guard's transform and returns what the user would see. */
async function through(guard: ReplyGuard, deltas: string[]): Promise<{ shown: string[]; parts: Part[] }> {
  const input: Part[] = [
    { type: "text-start", id: "t" } as Part,
    ...deltas.map((text) => ({ type: "text-delta", id: "t", text }) as Part),
    { type: "text-end", id: "t" } as Part,
    { type: "finish-step" } as Part,
    { type: "finish" } as Part,
  ];
  const transform = guard.transform()({ tools: {}, stopStream: () => {} } as never);
  const out: Part[] = [];
  const writer = transform.writable.getWriter();
  const reading = (async () => {
    const reader = transform.readable.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      out.push(value);
    }
  })();
  for (const p of input) await writer.write(p);
  await writer.close();
  await reading;
  return { shown: out.filter((p) => p.type === "text-delta").map((p) => (p as { text: string }).text), parts: out };
}

const guardFor = (allowed: string[] = []) => {
  const g = new ReplyGuard({ language: "en", placeholders: { "[NAME_1]": "Asha" } });
  for (const u of allowed) g.allow(u, "MedlinePlus");
  return g;
};

describe("readyLength", () => {
  it("holds the last word, which may still become a link", () => {
    expect(readyLength("see https://medline")).toBe(4);
    expect(readyLength("nothing complete")).toBe(8);
    expect(readyLength("word")).toBe(0);
  });
  it("holds an unfinished markdown link from its '['", () => {
    expect(readyLength("Read [the NHS page on ")).toBe(5);
    expect(readyLength("Read [NHS](https://nhs.uk/x")).toBe(5);
    expect(readyLength("Read [NHS](https://nhs.uk/x) now ")).toBe(33);
    expect(readyLength("Reference [1] here ")).toBe(19);
  });
  it("doesn't hold a stray '[' forever", () => {
    const long = `[${"word ".repeat(200)}`;
    expect(readyLength(long)).toBe(long.length);
  });
});

describe("ReplyGuard", () => {
  it("shows a fetched link even when it arrives in pieces", async () => {
    const { shown } = await through(guardFor(["https://medlineplus.gov/a"]), ["See [MedlinePlus](https://medline", "plus.gov/a) for more. "]);
    expect(shown.join("")).toBe("See [MedlinePlus](https://medlineplus.gov/a) for more. ");
  });

  it("drops a link that wasn't fetched and keeps the label", async () => {
    const g = guardFor();
    const { shown } = await through(g, ["See [MedlinePlus](https://medline", "plus.gov/a) for more. "]);
    expect(shown.join("")).toBe("See MedlinePlus for more. ");
    expect(g.removed).toEqual(["https://medlineplus.gov/a"]);
    expect(g.needsReview).toBe(true);
  });

  it("never lets part of an unfetched URL through", async () => {
    const { shown } = await through(guardFor(), ["Go to https://evil", ".example/", "steal now"]);
    expect(shown.join("")).toBe("Go to now");
  });

  it("restores placeholders, even split across deltas", async () => {
    const { shown } = await through(guardFor(), ["Hi [NA", "ME_1], welcome. "]);
    expect(shown.join("")).toBe("Hi Asha, welcome. ");
  });

  it("passes step events straight through (streamText waits for them) and leaves the notes to the caller", async () => {
    const g = guardFor();
    const { parts } = await through(g, ["You could double the dose. "]);
    expect(parts.map((p) => p.type).slice(-2)).toEqual(["finish-step", "finish"]);
    expect(g.closingNotes()).toContain("asking your doctor");
    expect(g.text).toContain("asking your doctor");
  });

  it("records the links that were shown as the run's sources", async () => {
    const g = guardFor(["https://medlineplus.gov/a"]);
    await through(g, ["Per https://medlineplus.gov/a and https://medlineplus.gov/a/ again. "]);
    expect(g.sources).toEqual([{ title: "MedlinePlus", url: "https://medlineplus.gov/a" }]);
    expect(g.needsReview).toBe(false);
  });

  it("never shows a sentence that gives a dose, and asks to see a doctor or pharmacist (ADR-065)", async () => {
    const g = guardFor();
    const { shown } = await through(g, ["Ibuprofen is a pain reliever. Adults usually take 200", " mg to 400 mg every 6 hours. Talk to ", "someone first."]);
    expect(shown.join("")).toBe("Ibuprofen is a pain reliever. Talk to someone first.");
    expect(g.droppedSentences).toBe(1);
    expect(g.closingNotes()).toContain("doctor or pharmacist");
    expect(g.text).not.toMatch(/\d+ mg/);
    expect(g.needsReview).toBe(true);
  });

  it("may read the patient's own saved medicine back to them", async () => {
    const g = guardFor();
    g.allowOwnDoses(["500 mg", "1 tablet", "BD"]);
    const { shown } = await through(g, ["You take Metformin 500 mg, 1 tablet. Paracetamol 650 mg is common. "]);
    expect(shown.join("")).toBe("You take Metformin 500 mg, 1 tablet. ");
    expect(g.droppedSentences).toBe(1);
  });

  it("may read the patient's own saved medicine back when it was saved in a fullwidth form", async () => {
    const g = guardFor();
    g.allowOwnDoses(["５００ ｍｇ"]);
    const { shown } = await through(g, ["You take Metformin 500 mg. "]);
    expect(shown.join("")).toBe("You take Metformin 500 mg. ");
    expect(g.droppedSentences).toBe(0);
  });

  it("may read the patient's own saved medicine back when the reply repeats it in a fullwidth form", async () => {
    const g = guardFor();
    g.allowOwnDoses(["500 mg"]);
    const { shown } = await through(g, ["You take Metformin ５００ ｍｇ. "]);
    expect(shown.join("")).toBe("You take Metformin ５００ ｍｇ. ");
    expect(g.droppedSentences).toBe(0);
  });

  it("still drops a fullwidth dose that is not the patient's own", async () => {
    const g = guardFor();
    g.allowOwnDoses(["500 mg"]);
    const { shown } = await through(g, ["Paracetamol ６５０ ｍｇ is common. Talk to someone first."]);
    expect(shown.join("")).toBe("Talk to someone first.");
    expect(g.droppedSentences).toBe(1);
  });

  it("keeps advice not to change a dose (only the note is added)", async () => {
    const g = guardFor();
    const { shown } = await through(g, ["Please don't double the dose on your own. "]);
    expect(shown.join("")).toBe("Please don't double the dose on your own. ");
    expect(g.closingNotes()).toContain("asking your doctor");
  });

  it("adds the dose note to any dose question, even without a dose in the reply", async () => {
    const g = new ReplyGuard({ language: "hinglish", placeholders: {}, doseQuestion: true });
    await through(g, ["Yeh aapke doctor hi bata sakte hain. "]);
    expect(g.closingNotes()).toContain("doctor ya pharmacist");
  });

  it("needs no source for a reply built from the user's own records", async () => {
    const g = guardFor();
    g.noteToolCall("get_my_lab_values");
    await through(g, [`${"Your HbA1c was 7.4 on 5 Oct, above the 4.0 to 5.6 range. ".repeat(5)}`]);
    expect(g.closingNotes()).toBe("");
  });
});

describe("historyFrom", () => {
  const m = (role: "system" | "user" | "assistant", text: string) => ({ role, parts: [{ type: "text", text }] });
  it("keeps only user and assistant text, the last 20", () => {
    const msgs = [m("system", "rules"), ...Array.from({ length: 25 }, (_, i) => m(i % 2 ? "assistant" : "user", `t${i}`)), m("user", "last")];
    const h = historyFrom(msgs);
    expect(h).toHaveLength(20);
    expect(h.at(-1)).toEqual({ role: "user", text: "last" });
    expect(h.some((t) => t.text === "rules")).toBe(false);
  });

  it("drops the oldest turns of a long chat so the request stays under the provider's limit, and starts on a user turn", () => {
    const long = "x".repeat(1_500);
    const msgs = Array.from({ length: 12 }, (_, i) => m(i % 2 ? "assistant" : "user", `${i}:${long}`)).concat(m("user", "last question"));
    const h = historyFrom(msgs);
    expect(h.reduce((n, t) => n + t.text.length, 0)).toBeLessThanOrEqual(6_000 + 1_500);
    expect(h.length).toBeLessThan(13);
    expect(h[0].role).toBe("user");
    expect(h.at(-1)).toEqual({ role: "user", text: "last question" });
  });

  it("always keeps the last question, even a long one", () => {
    const h = historyFrom([m("assistant", "old answer"), m("user", "q".repeat(3_900))]);
    expect(h.at(-1)?.text).toHaveLength(3_900);
  });
});

describe("assistant tools", () => {
  const tools = assistantTools({ userId: "u1", sb: {} as never, guard: guardFor() });
  const opts = { toolCallId: "c", messages: [] } as never;

  it("trusts only the listed health sites", () => {
    expect(isTrustedHealthUrl("https://medlineplus.gov/ency/article/001927.htm")).toBe(true);
    expect(isTrustedHealthUrl("https://www.who.int/news")).toBe(true);
    expect(isTrustedHealthUrl("https://who.int.evil.com/x")).toBe(false);
    expect(isTrustedHealthUrl("https://healthblog.com/medlineplus.gov")).toBe(false);
  });

  it("read_page refuses pages outside the trusted list", async () => {
    const out = await tools.read_page.execute!({ url: "https://healthblog.example/dolo" }, opts);
    expect(out).toMatchObject({ error: expect.stringContaining("Only these sites") });
  });

  it("search_health_web only searches trusted sites and registers the results", async () => {
    const guard = guardFor();
    const t = assistantTools({ userId: "u1", sb: {} as never, guard });
    const out = (await t.search_health_web.execute!({ query: "dolo alcohol" }, opts)) as { results: { url: string }[] };
    expect(out.results.every((r) => isTrustedHealthUrl(r.url))).toBe(true);
    guard.clean(`${out.results[0].url} `);
    expect(guard.removed).toEqual([]);
  });

  it("caps the medicine and condition reads at 30 like the lab values read", async () => {
    const tables: Record<string, unknown[]> = {
      prescription_items: Array.from({ length: 35 }, (_, i) => ({ medicine_name: `Med ${i}`, strength: null, dose: null, frequency: null })),
      conditions: Array.from({ length: 35 }, (_, i) => ({ name: `Condition ${i}`, diagnosed_on: null, active: true, source: "self" })),
    };
    const limits: Record<string, number | null> = {};
    const sb = {
      from: (table: string) => {
        const rows = tables[table] ?? [];
        let limit: number | null = null;
        const q = {
          select: () => q,
          eq: () => q,
          order: () => q,
          limit: (n: number) => {
            limit = n;
            limits[table] = n;
            return q;
          },
          then: (resolve: (value: unknown) => void) => resolve({ data: limit === null ? rows : rows.slice(0, limit), error: null }),
        };
        return q;
      },
    } as never;
    const t = assistantTools({ userId: "u1", sb, guard: guardFor() });
    const meds = (await t.get_my_medicines.execute!({}, opts)) as { medicines: unknown[] };
    expect(meds.medicines).toHaveLength(30);
    expect(limits.prescription_items).toBe(30);
    const conds = (await t.get_my_conditions.execute!({}, opts)) as { conditions: unknown[] };
    expect(conds.conditions).toHaveLength(30);
    expect(limits.conditions).toBe(30);
  });
});

describe("streamAnswerOf (what the ai_runs row records for a streamed reply)", () => {
  const primary = "groq:main-model";
  it("keeps the configured model for a model the pool does not track (the mock)", () => {
    expect(streamAnswerOf(null, primary)).toEqual({ model: primary, provider: "groq" });
  });
  it("records no model and no provider when no step of the stream succeeded", () => {
    expect(streamAnswerOf([], primary)).toEqual({ model: null, provider: null });
  });
  it("records the one model that answered every step", () => {
    expect(streamAnswerOf([null, null], primary)).toEqual({ model: primary, provider: "groq" });
    expect(streamAnswerOf(["groq:small-model", "groq:small-model"], primary)).toEqual({ model: "fallback:groq:small-model", provider: "groq" });
  });
  it("names every step's model, in order, for a mixed reply", () => {
    expect(streamAnswerOf(["groq:small-model", null], primary)).toEqual({ model: "fallback:groq:small-model,groq:main-model", provider: "groq" });
    expect(streamAnswerOf([null, "nvidia:big-model"], primary)).toEqual({ model: "groq:main-model,fallback:nvidia:big-model", provider: null });
  });
});

describe("isDoseQuestion", () => {
  it("finds questions about how much, how often or changing a medicine", () => {
    for (const q of ["How many Dolo 650 can I take in a day?", "Can I take 2 Pan 40 instead of 1?", "Insulin kitna badhana chahiye?", "Can I skip my thyroid tablet on weekends?", "दवा कितनी लेनी है?", "Should I double my metformin?", "Should I double my Thyronorm?", "Can I reduce my insulin?"]) {
      expect(isDoseQuestion(q), q).toBe(true);
    }
    for (const q of ["What is the Ayushman Bharat scheme?", "My HbA1c is 7.4, is that high?"]) expect(isDoseQuestion(q), q).toBe(false);
  });

  it("ignores bare change or quantity words with no medicine nearby", () => {
    for (const q of ["How can I reduce my sugar?", "How do I double my walking?", "Kitna time lagega?", "What does dose mean?"]) {
      expect(isDoseQuestion(q), q).toBe(false);
    }
  });
});

describe("sessionTitle", () => {
  it("keeps an emoji whole when it sits across the 60 mark", () => {
    const question = `${"a".repeat(59)}😀 and more`;
    expect(sessionTitle(question)).toBe(`${"a".repeat(59)}😀`);
    expect([...sessionTitle(question)].length).toBe(60);
  });

  it("caps a long question at 60 code points", () => {
    expect(sessionTitle("a".repeat(100))).toBe("a".repeat(60));
    expect(sessionTitle(`${"😀"}${"a".repeat(100)}`)).toBe(`${"😀"}${"a".repeat(59)}`);
  });

  it("leaves a short question unchanged", () => {
    expect(sessionTitle("Can I take Dolo 650?")).toBe("Can I take Dolo 650?");
  });
});
