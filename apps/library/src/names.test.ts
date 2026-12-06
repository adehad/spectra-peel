import { describe, expect, it } from "vitest";
import { assignTrackNumbers, hasArabic, outputPath, parseRawName, plainLatin, safeFileName } from "./names";

describe("parseRawName", () => {
  it("drops the yt-dlp id and reads the book number", () => {
    expect(parseRawName("33 Raqqat ʿAynāya Shawqan [1229827048].mp3")).toEqual({
      prefix: "33",
      title: "Raqqat ʿAynāya Shawqan",
    });
  });

  it("reads a letter variant as a version number", () => {
    expect(parseRawName("17a Ilzam Bāb Rabbik [1229352166].mp3")).toEqual({
      prefix: "17a",
      variant: 2,
      title: "Ilzam Bāb Rabbik",
    });
  });

  it("strips a doubled extension left before the id", () => {
    expect(parseRawName("23 Marḥaban Bin Nabī.mp3 [1427262094].mp3").title).toBe("Marḥaban Bin Nabī");
  });

  it("keeps dotted prefixes", () => {
    expect(parseRawName("0.2 دعاء يقرأ بعد الأسماء الحسنى [P-CEIq3Csws].mp3")).toEqual({
      prefix: "0.2",
      title: "دعاء يقرأ بعد الأسماء الحسنى",
    });
  });

  it("leaves names without a number alone", () => {
    expect(parseRawName("Allāh Allāh - Qasīdah.mp3")).toEqual({ title: "Allāh Allāh - Qasīdah" });
  });
});

describe("safeFileName", () => {
  it("removes characters Windows forbids and trailing dots", () => {
    expect(safeFileName('Al-Sharāb | Chapter 1: "x"?.')).toBe("Al-Sharab Chapter 1 x");
  });

  it("folds diacritics to plain Latin and drops ayn, hamza and quote marks", () => {
    expect(safeFileName("Ṭala' al-Badru ʿAlaynā")).toBe("Tala al-Badru Alayna");
    expect(safeFileName('Nūr ʾal-Ḥaqq ʻAlī’s `x` "y"')).toBe("Nur al-Haqq Alis x y");
  });

  it("leaves Arabic script untouched", () => {
    expect(safeFileName("طلع البدر علينا")).toBe("طلع البدر علينا");
    expect(safeFileName("أَحْمَد")).toBe("أَحْمَد");
  });

  it("folds only the Latin part of mixed text", () => {
    expect(safeFileName("Yā Rasūl يا رسول الله")).toBe("Ya Rasul يا رسول الله");
  });

  it("never returns an empty name", () => {
    expect(safeFileName("???")).toBe("Untitled");
  });

  it("suffixes Windows reserved device names, with or without an extension", () => {
    expect(safeFileName("CON")).toBe("CON_");
    expect(safeFileName("nul.txt")).toBe("nul_.txt");
    expect(safeFileName("Com1")).toBe("Com1_");
    expect(safeFileName("Console")).toBe("Console");
  });

  it("trims a space left at the 150 character cut", () => {
    expect(safeFileName(`${"a".repeat(149)} ${"b".repeat(50)}`)).toBe("a".repeat(149));
  });
});

describe("plainLatin", () => {
  it("drops diacritics", () => {
    expect(plainLatin("Ṭalaʿa al-Badru ʿAlaynā")).toBe("Tala'a al-Badru 'Alayna");
  });

  it("turns ayn, hamza and curly quotes into a straight apostrophe", () => {
    expect(plainLatin("ʿAlī ʾAmīn ʻUmar ‘x’ it’s")).toBe("'Ali 'Amin 'Umar 'x' it's");
  });

  it("keeps straight apostrophes and other punctuation", () => {
    expect(plainLatin("Ṭala' al-Badru (Version 2)")).toBe("Tala' al-Badru (Version 2)");
  });

  it("leaves Arabic script untouched", () => {
    expect(plainLatin("أَحْمَد ʿ")).toBe("أَحْمَد '");
  });

  it("folds only the Latin part of mixed text", () => {
    expect(plainLatin("Yā Rasūl يا رسول الله")).toBe("Ya Rasul يا رسول الله");
  });
});

describe("outputPath", () => {
  it("numbers tracks inside a collection", () => {
    expect(
      outputPath({ category: "Dhikr", collection: "Breezes of the Elect", track: 7, title: "Bi Fāṭima" }),
    ).toBe("Dhikr/Breezes of the Elect/07 - Bi Fatima.opus");
  });

  it("files tracks without a collection under Singles with the performer", () => {
    expect(outputPath({ category: "Dhikr", title: "Nasiri", performer: "Al-Maqasid" })).toBe(
      "Dhikr/Singles/Nasiri - Al-Maqasid.opus",
    );
  });
});

describe("assignTrackNumbers", () => {
  it("orders by book number with variants after their base", () => {
    const numbers = assignTrackNumbers([
      { id: "c", prefix: "18" },
      { id: "b", prefix: "17a" },
      { id: "a", prefix: "17" },
      { id: "d", prefix: "2" },
    ]);
    expect([...numbers.entries()].toSorted(([a], [b]) => a.localeCompare(b))).toEqual([
      ["a", 2],
      ["b", 3],
      ["c", 4],
      ["d", 1],
    ]);
  });
});

describe("hasArabic", () => {
  it("detects Arabic script", () => {
    expect(hasArabic("دلائل الخيرات")).toBe(true);
    expect(hasArabic("Dalāʾil")).toBe(false);
  });
});
