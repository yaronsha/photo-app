import { describe, expect, it } from "vitest";
import { albumKind } from "./queries";

// Same cases as album_kind in app/search/albums.py (tests/test_albums.py),
// plus the Unicode word-boundary cases JS needs spelled out.
describe("albumKind", () => {
  it("spots Google-made titles", () => {
    expect(albumKind("Spotlight on Noa", null, null)).toBe("google");
    expect(albumKind("trip to Vietnam", null, null)).toBe("google");
    expect(albumKind("Weekend in Eilat", null, null)).toBe("google");
    expect(albumKind("eti & Avi", null, null)).toBe("google");
    expect(albumKind("נועה & אבי", null, null)).toBe("google");
  });

  it("keeps family-made titles as own", () => {
    expect(albumKind("Memories of Grandpa", null, null)).toBe("own");
    expect(albumKind("Noa & Avi wedding", null, null)).toBe("own");
    expect(albumKind("Trip tomorrow", null, null)).toBe("own");
    expect(albumKind("Trip toאילת", null, null)).toBe("own");
  });

  it("calls long-span albums without a year about a person", () => {
    expect(albumKind("אתי", "1998-01-01", "2024-01-01")).toBe("people");
    expect(albumKind("Family 2019", "1998-01-01", "2024-01-01")).toBe("own");
    expect(albumKind("אתי", "2020-01-01", "2023-01-01")).toBe("own");
  });

  it("only counts a year as a whole word, Unicode letters included", () => {
    expect(albumKind("Album2019", "1998-01-01", "2024-01-01")).toBe("people");
    expect(albumKind("שנת2019", "1998-01-01", "2024-01-01")).toBe("people");
    expect(albumKind("שנת 2019", "1998-01-01", "2024-01-01")).toBe("own");
  });

  it("treats combining marks (niqqud, accents) as non-word, like Python", () => {
    // A mark right after the year is a word boundary in Python, so the year counts.
    expect(albumKind("2019\u05b8", "1998-01-01", "2024-01-01")).toBe("own");
    expect(albumKind("Trip to\u0301x", null, null)).toBe("google");
  });

  it("matches Python on Unicode digits and a trailing newline", () => {
    expect(albumKind("Family 19\u0669\u0669", "1998-01-01", "2024-01-01")).toBe("own");
    expect(albumKind("noa & avi\n", null, null)).toBe("google");
  });
});
