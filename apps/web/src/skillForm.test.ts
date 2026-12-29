import { describe, expect, test } from "bun:test";
import type { SkillSampleInfo } from "@switchboard/protocol";
import { renameSkill, skillBlocker, skillDraft, skillInput, skillOrigin } from "./skillForm.ts";

const main = "---\nname: slides\ndescription: 資料をスライドにする\n---\n\nname: 本文の行\n";
const sample: SkillSampleInfo = { name: "slides", description: "資料をスライドにする", files: { "SKILL.md": main, "template.html": "<p>1</p>" } };

describe("skillForm", () => {
  test("a sample as it is follows the sample; a changed name or file is sent with its files", () => {
    const draft = skillDraft(sample);
    expect(skillInput(draft, sample)).toEqual({ sample: "slides", files: null });
    const renamed = renameSkill(draft, "mine");
    expect(renamed.files["SKILL.md"]).toBe(main.replace("name: slides", "name: mine"));
    expect(skillInput(renamed, sample)).toEqual({ sample: "slides", files: renamed.files });
    const edited = { ...draft, files: { ...draft.files, "template.html": "<p>2</p>" } };
    expect(skillInput(edited, sample)).toEqual({ sample: "slides", files: edited.files });
    // the sample's own name and text again: it follows again
    expect(skillInput(renameSkill(renamed, "slides"), sample)).toEqual({ sample: "slides", files: null });
    expect(sample.files["SKILL.md"]).toBe(main); // the draft is a copy
  });

  test("from nothing: an empty SKILL.md whose name follows the draft's, sent as the person's own", () => {
    const draft = renameSkill(skillDraft(null), "tone");
    expect(draft.files).toEqual({ "SKILL.md": "---\nname: tone\ndescription: \n---\n\n" });
    expect(skillInput(draft, undefined)).toEqual({ sample: null, files: draft.files });
  });

  test("held back on the screen: no name, a name already added, an empty description", () => {
    expect(skillBlocker(skillDraft(null), [])).toBe("名前を入れてください");
    expect(skillBlocker(skillDraft(sample), ["slides"])).toBe("同じ名前のスキルがあります");
    expect(skillBlocker(renameSkill(skillDraft(null), "tone"), ["slides"])).toBe("description が空です");
    expect(skillBlocker(skillDraft(sample), ["other"])).toBeNull();
  });

  test("the list's words for where a skill comes from", () => {
    const of = (sampleName: string | null, follows: boolean, missing = false) => skillOrigin({ sample: sampleName, follows, missing });
    expect(of("slides", true)).toBe("サンプルのまま");
    expect(of("slides", false)).toBe("slides から変更");
    expect(of(null, false)).toBe("独自");
    expect(of("slides", true, true)).toBe("サンプル slides は Git にありません");
    expect(of("slides", false, true)).toBe("slides から変更（サンプルは Git にありません）");
  });
});
