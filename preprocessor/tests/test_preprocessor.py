from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from zh_preprocessor.claude import ClaudeAnnotator, CostLimitExceeded
from zh_preprocessor.cli import _write_outputs
from zh_preprocessor.lexicon import Lexicon
from zh_preprocessor.pipeline import build_text_file
from zh_preprocessor.schema import validate_text_file
from zh_preprocessor.text import character_script, detect_script, normalize_text, split_sentences


class Fixture:
    def __init__(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.cedict = self.root / "cedict.txt"
        self.cedict.write_text(
            "# CC-CEDICT fixture\n"
            "我 我 [wo3] /I; me/\n"
            "去 去 [qu4] /to go/\n"
            "银行 銀行 [yin2 hang2] /bank/\n"
            "今天 今天 [jin1 tian1] /today/\n",
            encoding="utf-8",
        )
        self.hsk = self.root / "hsk.json"
        self.hsk.write_text(
            json.dumps(
                [
                    {"simplified": "我", "level": ["new-1"]},
                    {"simplified": "去", "level": ["newest-1", "new-2"]},
                    {"simplified": "银行", "level": ["old-2", "new-3"]},
                ]
            ),
            encoding="utf-8",
        )
        self.lexicon = Lexicon(self.cedict, self.hsk)

    def close(self):
        self.temporary.cleanup()


def reader_validation(data: dict) -> dict:
    """Run the reader's TypeScript validateTextFile on data (requires Node.js)."""
    repository = Path(__file__).resolve().parents[2]
    schema_url = (repository / "reader/src/core/schema.ts").as_uri()
    script = (
        f"import {{ validateTextFile }} from {json.dumps(schema_url)};"
        "import { readFileSync } from 'node:fs';"
        "console.log(JSON.stringify(validateTextFile(JSON.parse(readFileSync(0, 'utf8')))));"
    )
    result = subprocess.run(
        [shutil.which("node"), "--experimental-strip-types", "--input-type=module", "-e", script],
        input=json.dumps(data, ensure_ascii=False),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(result.stdout)


class TextProcessingTests(unittest.TestCase):
    def test_normalizes_line_endings_and_preserves_paragraph_boundaries(self):
        self.assertEqual(
            normalize_text("  今天 \r\n 去银行。 \r\n\r\n\r\n再见  "),
            "今天\n去银行。\n\n再见",
        )

    def test_detects_simplified_traditional_and_mixed_text(self):
        self.assertEqual(detect_script("银行").script, "simp")
        self.assertEqual(detect_script("銀行").script, "trad")
        self.assertEqual(detect_script("Hello").script, "simp")
        mixed = detect_script("我們今天去銀行換錢了。\n\n我们明天还要去银行换钱。")
        self.assertEqual(mixed.script, "mixed")
        self.assertGreater(mixed.ratio, 0)
        self.assertEqual(
            detect_script("我们今天去银行换钱了。\n\n我們明天還要去銀行換錢。").script, "mixed"
        )

    def test_traditional_characters_that_opencc_rewrites_do_not_make_a_text_mixed(self):
        # Sentences from annotated traditional texts: 里, 台, 托 and 群 are standard there,
        # but OpenCC's s2t turns them into 裏, 臺, 託 and 羣.
        cases = [
            "《GTA 6》的故事設定在一個以佛羅里達州為靈感的虛構州份。",
            "《GTA 6》在首發時不會登陸PC平台。",
            "能與廣大玩家社群一同體驗這款遊戲。",
            # No traditional-only character here: it counts only toward the main script.
            "林克走進了遊戲的世界。\n\n在沃托里村附近，有一座很高的塔。",
        ]
        for text in cases:
            with self.subTest(text):
                self.assertEqual(detect_script(text).script, "trad")

    def test_a_short_or_thin_other_script_sentence_is_not_mixed(self):
        main = "我們今天去銀行換錢了。" * 3 + "\n\n"
        # Fewer than 8 Chinese characters: a heading or a short line.
        self.assertEqual(detect_script(main + "沃托里村 2\n\n我们去银行。").script, "trad")
        # 8 or more, but only one character specific to the other script (台).
        self.assertEqual(detect_script(main + "我在平台上看到了很多人。").script, "trad")
        # Other-script characters next to main-script ones in one sentence.
        self.assertEqual(detect_script(main + "我们今天去銀行换钱了。").script, "trad")
        # The same rules from the simplified side.
        self.assertEqual(detect_script("我们今天去银行换钱了。\n\n銀行。").script, "simp")

    def test_characters_standard_in_both_scripts_are_not_evidence_for_either(self):
        for character in "台里托准群秘岩余":
            self.assertIsNone(character_script(character), character)
        for character in "们银这个":
            self.assertEqual(character_script(character), "simp", character)
        for character in "們銀這個裡":
            self.assertEqual(character_script(character), "trad", character)

    def test_the_majority_of_script_specific_characters_sets_the_main_script(self):
        text = "銀行換錢。" * 3 + "\n\n银行。"
        self.assertEqual(detect_script(text).script, "trad")
        self.assertEqual(detect_script("银行换钱。" * 3 + "\n\n銀行。").script, "simp")

    def test_sentence_split_keeps_closing_quotes(self):
        sentences = split_sentences("他说：「好。」然后走！", 0)
        self.assertEqual([sentence.text for sentence in sentences], ["他说：「好。」", "然后走！"])
        self.assertEqual([sentence.id for sentence in sentences], ["p0s0", "p0s1"])

    def test_line_break_ends_a_sentence_without_punctuation(self):
        paragraph = normalize_text(
            "哪些情節挑戰會升級普爾亞平板？（5 個）\n"
            "#\t情節挑戰\t起點\t委託人\t獎勵\n"
            "1\t哈特諾村的研究所\t監視堡壘\t洛貝利\t神廟感應器\n"
            "3\t重大發明！傳送標記器！！\t哈特諾古代研究所\t洛貝利\t傳送標記器"
        )
        texts = [sentence.text for sentence in split_sentences(paragraph, 0)]
        self.assertEqual(texts, [
            "哪些情節挑戰會升級普爾亞平板？",
            "（5 個）",
            "\n# 情節挑戰 起點 委託人 獎勵",
            "\n1 哈特諾村的研究所 監視堡壘 洛貝利 神廟感應器",
            "\n3 重大發明！",
            "傳送標記器！！",
            " 哈特諾古代研究所 洛貝利 傳送標記器",
        ])
        self.assertEqual("".join(texts), paragraph)

    def test_line_break_after_punctuation_adds_no_empty_sentence(self):
        texts = [s.text for s in split_sentences("你好。\n「再見！」\n好", 0)]
        self.assertEqual(texts, ["你好。", "\n「再見！」", "\n好"])


class LocalPipelineTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture()

    def tearDown(self):
        self.fixture.close()

    def test_local_output_matches_schema_and_canonicalizes_both_scripts(self):
        source = "我去银行。 銀行"

        def annotate(sentence):
            return "", [
                self.fixture.lexicon.annotate(token)
                for token in self.fixture.lexicon.segment(sentence)
            ], {}

        data, normalized, report = build_text_file(
            source, "Sample", "auto", annotate, self.fixture.lexicon
        )
        self.assertEqual(normalized, source)
        # One word in each script is not a passage in the other script.
        self.assertEqual(data["script"], "simp")
        self.assertEqual(data["words"]["银行"]["countInText"], 2)
        self.assertEqual(data["words"]["银行"]["hsk"], "3")
        self.assertEqual(data["stats"]["wordCount"], 4)
        self.assertEqual(report["sentencesProcessed"], 2)
        self.assertEqual(validate_text_file(data), [])
        reconstructed = "".join(
            token["t"]
            for sentence in data["paragraphs"][0]["sentences"]
            for token in sentence["tokens"]
        )
        self.assertEqual(reconstructed, source)

    def test_numbers_latin_whitespace_and_punctuation_are_nonwords(self):
        tokens = [
            self.fixture.lexicon.annotate(token)
            for token in self.fixture.lexicon.segment("我 9 AM。")
        ]
        self.assertEqual("".join(token["t"] for token in tokens), "我 9 AM。")
        self.assertEqual([token["t"] for token in tokens if token.get("p")], [" 9 AM。"])

    def test_rejects_empty_source(self):
        with self.assertRaisesRegex(ValueError, "no text"):
            build_text_file(
                "  \n \n",
                "Empty",
                "auto",
                lambda sentence: ("", [], {}),
                self.fixture.lexicon,
            )

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for reader schema integration.")
    def test_generated_json_is_accepted_by_reader_validator(self):
        def annotate(sentence):
            return "", [
                self.fixture.lexicon.annotate(token)
                for token in self.fixture.lexicon.segment(sentence)
            ], {}

        data, _, _ = build_text_file(
            "我去银行。", "Schema integration", "auto", annotate, self.fixture.lexicon
        )
        result = reader_validation(data)
        self.assertTrue(result["ok"], result)

    def test_output_collision_requires_explicit_overwrite(self):
        output = self.fixture.root / "out"
        data = {"textId": "id"}
        paths = _write_outputs(output, "id", data, "source", {"ok": True})
        self.assertEqual(paths[1].read_text(encoding="utf-8"), "source")
        with self.assertRaises(FileExistsError):
            _write_outputs(output, "id", data, "changed", {"ok": False})
        self.assertEqual(paths[1].read_text(encoding="utf-8"), "source")
        _write_outputs(output, "id", data, "changed", {"ok": False}, overwrite=True)
        self.assertEqual(paths[1].read_text(encoding="utf-8"), "changed")

    def test_local_cli_runs_without_api_key_and_writes_three_outputs(self):
        source = self.fixture.root / "input.txt"
        source.write_text("我去银行。", encoding="utf-8")
        output = self.fixture.root / "out"
        environment = os.environ.copy()
        environment.pop("ANTHROPIC_API_KEY", None)
        environment["PYTHONPATH"] = str(Path(__file__).resolve().parents[1] / "src")
        command = [
            sys.executable,
            "-m",
            "zh_preprocessor",
            str(source),
            "--mode",
            "local",
            "--cedict",
            str(self.fixture.cedict),
            "--hsk",
            str(self.fixture.hsk),
            "--out",
            str(output),
        ]
        result = subprocess.run(command, env=environment, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        report_file = next(output.glob("*.report.json"))
        text_id = report_file.name.removesuffix(".report.json")
        json_file = output / f"{text_id}.json"
        generated = json.loads(json_file.read_text(encoding="utf-8"))
        self.assertEqual(generated["schemaVersion"], 1)
        self.assertEqual(validate_text_file(generated), [])
        self.assertEqual(json_file.stat().st_mode & 0o777, 0o600)
        self.assertTrue((output / f'{generated["textId"]}.source.txt').is_file())
        self.assertTrue((output / f'{generated["textId"]}.report.json').is_file())
        repeated = subprocess.run(command, env=environment, capture_output=True, text=True)
        self.assertEqual(repeated.returncode, 2)
        self.assertIn("Output already exists", repeated.stderr)


class FakeMessages:
    def __init__(self, responses):
        self.responses = iter(responses)
        self.calls = 0

    def create(self, **_kwargs):
        self.calls += 1
        response = next(self.responses)
        if isinstance(response, BaseException):
            raise response
        return response


def _claude_response(tokens, translation="I went to the bank."):
    payload = json.dumps({"translation": translation, "tokens": tokens})
    return SimpleNamespace(
        content=[SimpleNamespace(type="text", text=payload)],
        usage=SimpleNamespace(input_tokens=20, output_tokens=10),
    )


def _claude_tokens():
    return [
        {"t": "我", "py": "wǒ", "def": "I"},
        {"t": "去", "py": "qù", "def": "to go"},
        {"t": "银行", "py": "yínháng", "def": "bank"},
        {"t": "。"},
    ]


class ClaudeAnnotationTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture()

    def tearDown(self):
        self.fixture.close()

    def _annotator(self, responses, **kwargs):
        messages = FakeMessages(responses)
        return (
            ClaudeAnnotator(
                client=SimpleNamespace(messages=messages),
                lexicon=self.fixture.lexicon,
                model="test-model",
                cache_path=self.fixture.root / "cache.sqlite3",
                sleep=lambda _delay: None,
                **kwargs,
            ),
            messages,
        )

    def test_valid_response_is_cached_by_sentence_and_model(self):
        annotator, messages = self._annotator([_claude_response(_claude_tokens())])
        first = annotator.annotate("我去银行。")
        cached_annotator, cached_messages = self._annotator([])
        second = cached_annotator.annotate("我去银行。")
        self.assertEqual(messages.calls, 1)
        self.assertEqual(cached_messages.calls, 0)
        self.assertEqual(first[0], "I went to the bank.")
        self.assertEqual(first[1][2]["k"], "银行")
        self.assertEqual(first[1][2]["src"], "claude")
        self.assertEqual(second[2], {"cache_hits": 1})

    def test_invalid_segmentation_retries_then_falls_back_to_local(self):
        wrong = _claude_response([{"t": "我", "py": "wǒ", "def": "I"}])
        valid = _claude_response(_claude_tokens())
        annotator, messages = self._annotator([wrong, valid], retries=1)
        translation, tokens, usage = annotator.annotate("我去银行。")
        self.assertEqual(messages.calls, 2)
        self.assertEqual(usage["retries"], 1)
        self.assertEqual(translation, "I went to the bank.")

        (self.fixture.root / "cache.sqlite3").unlink()
        self.assertEqual("".join(token["t"] for token in tokens), "我去银行。")

        fallback, fallback_messages = self._annotator([wrong, wrong], retries=1)
        translation, tokens, usage = fallback.annotate("我去银行。")
        self.assertEqual(fallback_messages.calls, 2)
        self.assertEqual(translation, "")
        self.assertTrue(usage["fallback"])
        self.assertTrue(all(token.get("src") == "local" for token in tokens if "k" in token))

    def test_max_cost_stops_before_api_call(self):
        annotator, messages = self._annotator(
            [_claude_response(_claude_tokens())], max_cost=0
        )
        with self.assertRaisesRegex(CostLimitExceeded, "no Claude requests were made"):
            annotator.preflight(["我去银行。"])
        self.assertEqual(messages.calls, 0)

    def test_preflight_sums_unique_uncached_sentences_and_skips_cache_hits(self):
        annotator, messages = self._annotator([_claude_response(_claude_tokens())])
        first_sentence_cost = annotator.preflight(["我去银行。"])
        self.assertGreater(first_sentence_cost, 0)
        annotator.max_cost = first_sentence_cost * 1.05
        annotator.annotate("我去银行。")
        self.assertEqual(annotator.preflight(["我去银行。", "我去银行。"]), 0)
        with self.assertRaises(CostLimitExceeded):
            annotator.preflight(["我去银行。", "银行我去。"])
        self.assertGreater(annotator.preflight_estimate, 0)
        self.assertEqual(messages.calls, 1)


if __name__ == "__main__":
    unittest.main()


from zh_preprocessor import skill  # noqa: E402

GOOD_TOKENS = {
    "我去银行。": [
        {"t": "我", "py": "wǒ", "def": "I"},
        {"t": "去", "py": "qù", "def": "to go"},
        {"t": "银行", "py": "yínháng", "def": "bank"},
        {"t": "。"},
    ],
    "今天我去。": [
        {"t": "今天", "py": "jīntiān", "def": "today"},
        {"t": "我", "py": "wǒ", "def": "I"},
        {"t": "去", "py": "qù", "def": "to go"},
        {"t": "。"},
    ],
}


class SkillTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture()
        self.root = self.fixture.root
        self.output = self.root / "out"

    def tearDown(self):
        self.fixture.close()

    def _prepare(self, text="我去银行。今天我去。\n\n我去银行。", **kwargs):
        source = self.root / "input.txt"
        source.write_text(text, encoding="utf-8")
        options = {
            "title": "Skill test",
            "output_dir": self.output,
            "work_root": self.root / "work",
            "chunk_size": 2,
            "cedict": self.fixture.cedict,
            "hsk": self.fixture.hsk,
        }
        options.update(kwargs)
        result = skill.prepare(source, **options)
        return Path(result["workDir"]), result

    def _write(self, work_dir, number, sentences):
        path = skill._chunk_path(work_dir, number, "output")
        path.write_text(json.dumps(sentences, ensure_ascii=False), encoding="utf-8")

    def _good_output(self, work_dir, number):
        chunk = json.loads(skill._chunk_path(work_dir, number, "input").read_text("utf-8"))
        return [
            {
                "id": sentence["id"],
                "translation": "A translation.",
                "tokens": GOOD_TOKENS[sentence["text"]],
            }
            for sentence in chunk["sentences"]
        ]

    def _complete(self, work_dir):
        while not (step := skill.next_chunk(work_dir))["done"]:
            self._write(work_dir, step["chunk"], self._good_output(work_dir, step["chunk"]))
            self.assertEqual(skill.validate(work_dir, step["chunk"])["status"], "done")

    def test_prepare_writes_chunks_with_dictionary_candidates(self):
        work_dir, result = self._prepare()
        self.assertEqual(result["sentenceCount"], 3)
        self.assertEqual(result["chunkCount"], 2)
        self.assertEqual(result["chunksPending"], [1, 2])
        chunk = json.loads(skill._chunk_path(work_dir, 1, "input").read_text("utf-8"))
        self.assertEqual([s["id"] for s in chunk["sentences"]], ["p0s0", "p0s1"])
        bank = chunk["sentences"][0]["tokens"][2]
        self.assertEqual(bank["t"], "银行")
        self.assertEqual(bank["candidates"], [{"py": "yín háng", "def": "bank"}])
        self.assertEqual(chunk["sentences"][0]["tokens"][3], {"t": "。"})

    def test_prepare_resumes_existing_work_without_resetting(self):
        work_dir, _ = self._prepare()
        self._write(work_dir, 1, self._good_output(work_dir, 1))
        skill.validate(work_dir, 1)
        _, again = self._prepare()
        self.assertTrue(again["resumed"])
        self.assertEqual(again["chunksDone"], 1)
        self.assertEqual(again["chunksPending"], [2])
        self.assertEqual(skill.next_chunk(work_dir)["chunk"], 2)

    def test_prepare_refuses_output_inside_repository(self):
        repository = Path(__file__).resolve().parents[2]
        with self.assertRaises(skill.SkillError):
            self._prepare(output_dir=repository / "out")

    def test_validate_rejects_altered_text_dropped_token_and_missing_sentence(self):
        work_dir, _ = self._prepare()
        good = self._good_output(work_dir, 1)
        cases = {
            "altered": [{**good[0], "tokens": [{"t": "我", "py": "wǒ", "def": "I"},
                                               {"t": "来", "py": "lái", "def": "come"},
                                               {"t": "银行", "py": "yínháng", "def": "bank"},
                                               {"t": "。"}]}, good[1]],
            "dropped": [{**good[0], "tokens": good[0]["tokens"][:3]}, good[1]],
            "missing": [good[1]],
        }
        lexicon = self.fixture.lexicon
        chunk = json.loads(skill._chunk_path(work_dir, 1, "input").read_text("utf-8"))
        for name, output in cases.items():
            with self.subTest(name):
                _, errors = skill.check_chunk_output(chunk, output, lexicon)
                self.assertTrue(errors)
        self.assertEqual(skill.check_chunk_output(chunk, good, lexicon)[1], [])

    def test_validate_rejects_simplified_swap_in_traditional_text(self):
        work_dir, _ = self._prepare(text="我去銀行。", script="trad")
        swapped = [{"id": "p0s0", "translation": "I go to the bank.", "tokens": GOOD_TOKENS["我去银行。"]}]
        self._write(work_dir, 1, swapped)
        result = skill.validate(work_dir, 1)
        self.assertEqual(result["status"], "retry")
        self.assertIn("reconstruct", " ".join(result["errors"]))
        kept = [{**swapped[0], "tokens": [*swapped[0]["tokens"][:2],
                                          {"t": "銀行", "py": "yínháng", "def": "bank"},
                                          {"t": "。"}]}]
        self._write(work_dir, 1, kept)
        self.assertEqual(skill.validate(work_dir, 1)["status"], "done")
        result = json.loads(skill._chunk_path(work_dir, 1, "result").read_text("utf-8"))
        self.assertEqual(result[0]["tokens"][2]["t"], "銀行")
        self.assertEqual(result[0]["tokens"][2]["k"], "银行")

    def test_validate_rejects_invented_definition_for_unknown_word(self):
        work_dir, _ = self._prepare(text="我去北京。")
        tokens = [{"t": "我", "py": "wǒ", "def": "I"}, {"t": "去", "py": "qù", "def": "to go"},
                  {"t": "北京", "py": "Běijīng", "def": "Beijing"}, {"t": "。"}]
        self._write(work_dir, 1, [{"id": "p0s0", "translation": "I go to Beijing.", "tokens": tokens}])
        result = skill.validate(work_dir, 1)
        self.assertIn("defSource", " ".join(result["errors"]))
        tokens[2].update({"def": skill.UNAVAILABLE, "defSource": "unknown"})
        self._write(work_dir, 1, [{"id": "p0s0", "translation": "I go to Beijing.", "tokens": tokens}])
        self.assertEqual(skill.validate(work_dir, 1)["status"], "done")

    def test_validate_rejects_unavailable_for_dictionary_word_and_offers_candidates(self):
        # A merge Claude could not look up (e.g. jieba split 银 + 行) must not keep the
        # placeholder when the merged word is in CC-CEDICT.
        work_dir, _ = self._prepare(text="我去银行。")
        tokens = [{"t": "我", "py": "wǒ", "def": "I"}, {"t": "去", "py": "qù", "def": "to go"},
                  {"t": "银行", "py": "yínháng", "def": skill.UNAVAILABLE}, {"t": "。"}]
        self._write(work_dir, 1, [{"id": "p0s0", "translation": "I go to the bank.", "tokens": tokens}])
        result = skill.validate(work_dir, 1)
        self.assertEqual(result["status"], "retry")
        message = " ".join(result["errors"])
        self.assertIn("银行", message)
        self.assertIn("bank", message)
        tokens[2]["def"] = "bank"
        self._write(work_dir, 1, [{"id": "p0s0", "translation": "I go to the bank.", "tokens": tokens}])
        self.assertEqual(skill.validate(work_dir, 1)["status"], "done")

    def test_three_failures_fall_back_to_local_annotation(self):
        work_dir, _ = self._prepare()
        for attempt in range(3):
            self._write(work_dir, 1, [])
            result = skill.validate(work_dir, 1)
        self.assertEqual(result["status"], "fallback")
        self._write(work_dir, 2, self._good_output(work_dir, 2))
        skill.validate(work_dir, 2)
        assembled = skill.assemble(work_dir, no_quiz=True)
        self.assertEqual(assembled["chunksFallbackToLocal"], [1])
        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        first = data["paragraphs"][0]["sentences"][0]
        self.assertEqual(first["translation"], "")
        self.assertEqual({t.get("src") for t in first["tokens"] if not t.get("p")}, {"local"})
        report = json.loads(Path(assembled["report"]).read_text("utf-8"))
        self.assertEqual(report["sentencesFallbackToLocal"], 2)
        self.assertEqual(report["mode"], "skill")

    def test_assemble_refuses_pending_chunks(self):
        work_dir, _ = self._prepare()
        with self.assertRaises(skill.SkillError):
            skill.assemble(work_dir, no_quiz=True)

    def test_assemble_matches_local_cli_shape_and_passes_validators(self):
        text = "我去银行。今天我去。\n\n我去银行。"
        work_dir, _ = self._prepare(text=text)
        self._complete(work_dir)
        assembled = skill.assemble(work_dir, no_quiz=True)
        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        self.assertEqual(validate_text_file(data), [])
        if shutil.which("node"):
            self.assertTrue(reader_validation(data)["ok"])
        lexicon = self.fixture.lexicon
        local, _, _ = build_text_file(
            text, "Skill test", "auto",
            lambda s: ("", [lexicon.annotate(t) for t in lexicon.segment(s)], {}), lexicon,
        )
        self.assertEqual(data["textId"], local["textId"])
        self.assertEqual(Path(assembled["json"]).name, f'{local["textId"]}.json')
        ids = lambda d: [s["id"] for p in d["paragraphs"] for s in p["sentences"]]
        self.assertEqual(ids(data), ids(local))
        self.assertEqual(data["paragraphs"][0]["sentences"][0]["translation"], "A translation.")
        self.assertTrue(Path(assembled["source"]).is_file())
        self.assertTrue(Path(assembled["report"]).is_file())

    def test_assemble_without_overwrite_leaves_existing_files_untouched(self):
        work_dir, _ = self._prepare()
        self._complete(work_dir)
        assembled = skill.assemble(work_dir, no_quiz=True)
        paths = [Path(assembled[key]) for key in ("json", "source", "report")]
        before = [path.read_bytes() for path in paths]
        exit_code = skill.main(["assemble", str(work_dir), "--no-quiz"])
        self.assertEqual(exit_code, 2)
        self.assertEqual([path.read_bytes() for path in paths], before)
        self.assertEqual(skill.main(["assemble", str(work_dir), "--overwrite", "--no-quiz"]), 0)


FIXTURES = Path(__file__).resolve().parent / "fixtures"
GAP_SENTENCE = "她发现水槽下面的滤水器坏了。"
GAP_GLOSSES = {
    "今天": "today", "早上": "morning", "在": "at", "厨房": "kitchen", "里": "inside",
    "喝": "to drink", "了": "completed action marker", "一": "one", "杯": "cup", "水": "water",
    "她": "she", "发现": "to discover", "水槽": "sink", "下面": "under", "的": "possessive particle",
    "坏": "broken", "给": "to give", "朋友": "friend", "打电话": "to make a telephone call",
    "笑": "to laugh", "着": "action in progress", "说": "to say", "最近": "recently",
    "很": "very", "买": "to buy", "一个": "a", "新": "new", "现在": "now", "干净": "clean",
    "亚马逊": "Amazon", "创始人": "founder", "年轻": "young", "时": "when", "纽约": "New York",
    "工作": "to work", "我": "I", "邻居": "neighbor", "先生": "Mr.", "也": "also",
    "喜欢": "to like", "唱歌": "to sing", "后来": "later", "搬": "to move", "到": "to reach",
    "西雅图": "Seattle",
}
FILTER_BASIS = {"kind": "transparent_compound", "note": "滤 to filter + 水 water + 器 device"}
NAME_BASIS = {"kind": "components", "note": "莉: used in the transliteration of female names"}
SURNAME_BASIS = {"kind": "sentence_context", "note": "followed by 先生 (Mr.)"}
REFERENT_BASIS = {"kind": "identified_referent",
                  "note": "introduced as 亚马逊的创始人 (founder of Amazon) in p2s0"}
# How the fixture's gap words should be annotated under the name ladder.
GAP_ANNOTATIONS = {
    "滤水器": ("water filter", "contextual", FILTER_BASIS),
    "雪莉": ("female given name", "contextual", NAME_BASIS),
    "斯威夫特": ("surname", "contextual", SURNAME_BASIS),
    "贝索斯": ("Jeff Bezos, founder of Amazon", "contextual", REFERENT_BASIS),
    "叽萌": ("[definition unavailable]", "unknown", None),
}


def gap_token(t, definition, **fields):
    return {"t": t, "py": "x", "def": definition, **fields}


def known(t):
    return gap_token(t, GAP_GLOSSES[t])


class DictionaryGapTests(unittest.TestCase):
    """The skill's dictionary-gap contract: dictionary, contextual (with basis) or unknown."""

    def setUp(self):
        self.fixture = Fixture()
        self.lexicon = Lexicon(FIXTURES / "dictionary-gaps-cedict.txt", self.fixture.hsk)

    def tearDown(self):
        self.fixture.close()

    def check(self, filter_token):
        """Validate GAP_SENTENCE with the 滤水器 token replaced; return the error list."""
        tokens = [known(t) for t in ("她", "发现", "水槽", "下面", "的")]
        tokens += [filter_token, known("坏"), known("了"), {"t": "。"}]
        chunk = {"sentences": [{"id": "p0s0", "text": GAP_SENTENCE}]}
        output = [{"id": "p0s0", "translation": "She found the water filter was broken.",
                   "tokens": tokens}]
        return skill.check_chunk_output(chunk, output, self.lexicon)[1]

    def filter_token(self, definition, **fields):
        return gap_token("滤水器", definition, **fields)

    def test_fixture_text_has_known_invented_name_and_compound_words(self):
        text = (FIXTURES / "dictionary-gaps.txt").read_text("utf-8")
        for word in ("厨房", "水槽", "朋友"):
            self.assertIn(word, self.lexicon)
        for word in GAP_ANNOTATIONS:
            self.assertIn(word, text)
            self.assertNotIn(word, self.lexicon)

    def test_prepare_lists_gap_evidence_and_sentences(self):
        result = skill.prepare(
            FIXTURES / "dictionary-gaps.txt", output_dir=self.fixture.root / "out",
            work_root=self.fixture.root / "work", cedict=FIXTURES / "dictionary-gaps-cedict.txt",
            hsk=self.fixture.hsk,
        )
        chunk = json.loads(skill._chunk_path(Path(result["workDir"]), 1, "input").read_text("utf-8"))
        gaps = {gap["word"]: gap for gap in chunk["gaps"]}
        self.assertTrue({"雪莉", "滤水器", "叽萌"} <= set(gaps))
        self.assertNotIn("厨房", gaps)
        parts = {part["part"]: part["candidates"] for part in gaps["滤水器"]["components"]}
        self.assertEqual(set(parts), {"滤", "水", "器"})
        self.assertIn("to filter", parts["滤"][0]["def"])
        self.assertEqual([s["id"] for s in gaps["滤水器"]["sentences"]], ["p0s1", "p1s1"])
        self.assertEqual(gaps["滤水器"]["sentences"][0]["text"].strip(), GAP_SENTENCE)
        self.assertEqual({p["part"] for p in gaps["雪莉"]["components"]}, {"雪", "莉"})

    def test_prepare_shows_where_a_name_appears_in_other_chunks(self):
        result = skill.prepare(
            FIXTURES / "dictionary-gaps.txt", output_dir=self.fixture.root / "out",
            work_root=self.fixture.root / "work", cedict=FIXTURES / "dictionary-gaps-cedict.txt",
            hsk=self.fixture.hsk, chunk_size=3,
        )
        work_dir = Path(result["workDir"])
        last = json.loads(skill._chunk_path(work_dir, 3, "input").read_text("utf-8"))
        bezos = next(gap for gap in last["gaps"] if gap["word"] == "贝索斯")
        self.assertEqual([s["id"] for s in bezos["sentences"]], ["p3s0"])
        self.assertEqual(bezos["elsewhere"],
                         [{"id": "p2s0", "text": "亚马逊的创始人贝索斯年轻时在纽约工作。"}])

    # --- dictionary words ---------------------------------------------------------------

    def test_unknown_with_placeholder_is_accepted_beside_dictionary_glosses(self):
        self.assertEqual(self.check(self.filter_token(skill.UNAVAILABLE, defSource="unknown")), [])

    def test_dictionary_word_with_changed_definition_is_rejected(self):
        tokens = [known(t) for t in ("她", "发现")] + [gap_token("水槽", "garage")]
        chunk = {"sentences": [{"id": "p0s0", "text": "她发现水槽"}]}
        errors = skill.check_chunk_output(
            chunk, [{"id": "p0s0", "translation": "x", "tokens": tokens}], self.lexicon)[1]
        self.assertEqual(len(errors), 1)
        self.assertIn("matches no CC-CEDICT sense", errors[0])
        self.assertIn("sink", errors[0])  # the fix hint lists the real sense

    def test_dictionary_word_cannot_be_marked_contextual_unknown_or_given_a_basis(self):
        cases = {
            "contextual": {"def": "sink", "defSource": "contextual", "basis": FILTER_BASIS},
            "unknown": {"def": skill.UNAVAILABLE, "defSource": "unknown"},
            "basis": {"def": "sink", "basis": FILTER_BASIS},
            "placeholder": {"def": skill.UNAVAILABLE},
        }
        for name, fields in cases.items():
            with self.subTest(name):
                tokens = [known("她"), known("发现"), {"t": "水槽", "py": "x", **fields}]
                chunk = {"sentences": [{"id": "p0s0", "text": "她发现水槽"}]}
                errors = skill.check_chunk_output(
                    chunk, [{"id": "p0s0", "translation": "x", "tokens": tokens}], self.lexicon)[1]
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("水槽", errors[0])

    # --- words missing from CC-CEDICT -------------------------------------------------

    def test_missing_word_without_defsource_is_rejected_with_evidence(self):
        errors = self.check(self.filter_token(skill.UNAVAILABLE))
        self.assertEqual(len(errors), 1)
        self.assertIn("needs a defSource", errors[0])
        self.assertIn("to filter", errors[0])  # component evidence is offered

    def test_missing_word_cannot_claim_dictionary_or_an_unknown_source(self):
        for source in ("dictionary", "guess"):
            with self.subTest(source):
                errors = self.check(self.filter_token("water filter", defSource=source))
                self.assertEqual(len(errors), 1)
                self.assertIn("defSource", errors[0])

    def test_unknown_must_keep_placeholder_and_take_no_basis(self):
        invented = self.check(self.filter_token("water filter", defSource="unknown"))
        self.assertIn('def must be exactly "[definition unavailable]"', " ".join(invented))
        with_basis = self.check(self.filter_token(skill.UNAVAILABLE, defSource="unknown",
                                                  basis=FILTER_BASIS))
        self.assertIn('remove its "basis"', " ".join(with_basis))

    def test_contextual_with_valid_component_basis_is_accepted(self):
        token = self.filter_token("water filter", defSource="contextual", basis=FILTER_BASIS)
        self.assertEqual(self.check(token), [])

    def test_contextual_without_or_with_invalid_basis_is_rejected(self):
        cases = {
            "missing": None,
            "no note": {"kind": "components", "note": " "},
            "bad kind": {"kind": "intuition", "note": "滤 filter"},
            "not a dict": "components",
        }
        for name, basis in cases.items():
            with self.subTest(name):
                fields = {"defSource": "contextual", "def": "water filter"}
                if basis is not None:
                    fields["basis"] = basis
                errors = self.check({"t": "滤水器", "py": "x", **fields})
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("basis", errors[0])

    def test_contextual_gloss_over_twelve_words_is_rejected(self):
        long = "a device that removes impurities from the water supplied to a kitchen sink"
        errors = self.check({"t": "滤水器", "py": "x", "defSource": "contextual", "def": long,
                             "basis": FILTER_BASIS})
        self.assertEqual(len(errors), 1)
        self.assertIn("limit is 12", errors[0])

    def test_contextual_placeholder_is_rejected(self):
        errors = self.check({"t": "滤水器", "py": "x", "defSource": "contextual",
                             "def": skill.UNAVAILABLE, "basis": FILTER_BASIS})
        self.assertIn('Use "unknown"', " ".join(errors))

    def test_component_basis_must_name_components_that_exist(self):
        vague = self.check({"t": "滤水器", "py": "x", "defSource": "contextual",
                            "def": "water filter",
                            "basis": {"kind": "components", "note": "looks like a filter"}})
        self.assertIn("names none of its characters", " ".join(vague))
        # A word whose characters have no dictionary entries has no components to cite.
        lone = skill.check_chunk_output(
            {"sentences": [{"id": "p0s0", "text": "鿏"}]},
            [{"id": "p0s0", "translation": "x", "tokens": [
                {"t": "鿏", "py": "x", "def": "element", "defSource": "contextual",
                 "basis": {"kind": "components", "note": "鿏 radical"}}]}],
            self.lexicon)[1]
        self.assertIn("no dictionary components", " ".join(lone))

    def test_sentence_context_basis_must_quote_the_text(self):
        unquoted = self.check({"t": "滤水器", "py": "x", "defSource": "contextual",
                               "def": "water filter",
                               "basis": {"kind": "sentence_context", "note": "obvious from context"}})
        self.assertIn("quotes nothing from the text", " ".join(unquoted))
        self_quote = self.check({"t": "滤水器", "py": "x", "defSource": "contextual",
                                 "def": "water filter",
                                 "basis": {"kind": "sentence_context", "note": "滤水器"}})
        self.assertIn("quotes nothing from the text", " ".join(self_quote))
        quoted = self.check({"t": "滤水器", "py": "x", "defSource": "contextual",
                             "def": "water filter",
                             "basis": {"kind": "sentence_context",
                                       "note": "located 水槽下面 (under the sink) and 坏了 (broke)"}})
        self.assertEqual(quoted, [])

    # --- names ----------------------------------------------------------------------------

    def check_words(self, words, overrides, source_text=None):
        """Validate one sentence made of `words`; gap words take fields from `overrides`."""
        tokens = []
        for word in words:
            if word in overrides:
                tokens.append({"t": word, "py": "x", **overrides[word]})
            elif word in "，。":
                tokens.append({"t": word})
            else:
                tokens.append(known(word))
        chunk = {"sentences": [{"id": "p0s0", "text": "".join(words)}]}
        output = [{"id": "p0s0", "translation": "x", "tokens": tokens}]
        return skill.check_chunk_output(chunk, output, self.lexicon, source_text)[1]

    @staticmethod
    def annotated(word, definition=None, basis=None):
        default_def, source, default_basis = GAP_ANNOTATIONS[word]
        fields = {"def": definition or default_def, "defSource": source}
        if (basis or default_basis) is not None:
            fields["basis"] = basis or default_basis
        return fields

    def test_names_take_a_category_gloss_with_evidence(self):
        shirley = ["今天", "早上", "，", "雪莉", "在", "厨房", "里", "喝", "了", "一", "杯", "水", "。"]
        self.assertEqual(self.check_words(shirley, {"雪莉": self.annotated("雪莉")}), [])
        swift = ["我", "的", "邻居", "斯威夫特", "先生", "也", "很", "喜欢", "唱歌", "。"]
        self.assertEqual(self.check_words(swift, {"斯威夫特": self.annotated("斯威夫特")}), [])
        # A name still needs evidence: a sentence-context note must quote the text.
        bare = self.check_words(swift, {"斯威夫特": self.annotated(
            "斯威夫特", basis={"kind": "sentence_context", "note": "sounds like a surname"})})
        self.assertIn("quotes nothing from the text", " ".join(bare))

    def test_identified_referent_quotes_identifying_text_from_any_chunk(self):
        later = ["后来", "，", "贝索斯", "搬", "到", "了", "西雅图", "。"]
        source = (FIXTURES / "dictionary-gaps.txt").read_text("utf-8")
        bezos = {"贝索斯": self.annotated("贝索斯")}
        self.assertEqual(self.check_words(later, bezos, source), [])
        # The introduction is in another chunk, so the chunk alone cannot support it.
        self.assertIn("quotes nothing from the text", " ".join(self.check_words(later, bezos)))

    def test_identified_referent_without_identifying_quote_is_rejected(self):
        later = ["后来", "，", "贝索斯", "搬", "到", "了", "西雅图", "。"]
        source = (FIXTURES / "dictionary-gaps.txt").read_text("utf-8")
        for note in ("a famous billionaire", "贝索斯 is well known"):
            with self.subTest(note):
                errors = self.check_words(later, {"贝索斯": self.annotated(
                    "贝索斯", basis={"kind": "identified_referent", "note": note})}, source)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("identifying words", errors[0])

    def test_identified_referent_quote_relevance_is_not_checked(self):
        # Documents a limit: the validator checks that a quote exists, not that it identifies
        # the person. "喜欢唱歌" is quoted text, so a Taylor Swift guess passes mechanically;
        # only the instructions and the report review catch it.
        swift = ["我", "的", "邻居", "斯威夫特", "先生", "也", "很", "喜欢", "唱歌", "。"]
        guess = {"def": "Taylor Swift, singer", "defSource": "contextual",
                 "basis": {"kind": "identified_referent", "note": "喜欢唱歌 (likes singing)"}}
        self.assertEqual(self.check_words(swift, {"斯威夫特": guess}), [])

    # --- assembly and report ------------------------------------------------------------

    def test_assemble_writes_provenance_and_review_lists(self):
        out = self.fixture.root / "out"
        result = skill.prepare(
            FIXTURES / "dictionary-gaps.txt", output_dir=out, work_root=self.fixture.root / "work",
            cedict=FIXTURES / "dictionary-gaps-cedict.txt", hsk=self.fixture.hsk,
        )
        work_dir = Path(result["workDir"])
        chunk = json.loads(skill._chunk_path(work_dir, 1, "input").read_text("utf-8"))
        output = []
        for sentence in chunk["sentences"]:
            tokens = []
            for token in sentence["tokens"]:
                t = token["t"]
                if "py" not in token:
                    tokens.append({"t": t})
                elif t == "一杯":
                    tokens += [known("一"), known("杯")]
                elif t in GAP_ANNOTATIONS:
                    tokens.append({"t": t, "py": "x", **self.annotated(t)})
                else:
                    tokens.append(known(t))
            output.append({"id": sentence["id"], "translation": "T.", "tokens": tokens})
        skill._chunk_path(work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        validation = skill.validate(work_dir, 1)
        self.assertEqual(validation["status"], "done", validation["errors"])

        assembled = skill.assemble(work_dir, no_quiz=True)
        self.assertEqual(assembled["definitionSources"]["contextual"], 4)
        self.assertEqual(assembled["definitionSources"]["unknown"], 1)
        self.assertEqual(assembled["unknownDefinitions"], ["叽萌"])
        self.assertEqual(assembled["identifiedReferents"],
                         [{"word": "贝索斯", "def": "Jeff Bezos, founder of Amazon"}])
        self.assertEqual(
            {item["word"]: (item["def"], item["basis"]) for item in assembled["contextualGlosses"]},
            {"滤水器": ("water filter", "transparent_compound"),
             "雪莉": ("female given name", "components"),
             "斯威夫特": ("surname", "sentence_context")})

        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        self.assertEqual(validate_text_file(data), [])
        if shutil.which("node"):
            self.assertTrue(reader_validation(data)["ok"])
        words = data["words"]
        self.assertEqual(words["厨房"]["defSource"], "dictionary")
        self.assertEqual(words["叽萌"], words["叽萌"] | {"defSource": "unknown",
                                                     "def": skill.UNAVAILABLE})
        self.assertNotIn("basis", words["叽萌"])
        self.assertEqual(words["贝索斯"]["basis"], REFERENT_BASIS)
        self.assertEqual(words["贝索斯"]["def"], skill.UNAVAILABLE)
        # The entry def stays the dictionary field; the contextual gloss lives on tokens only.
        self.assertEqual(words["滤水器"]["def"], skill.UNAVAILABLE)
        self.assertEqual(words["滤水器"]["defSource"], "contextual")
        self.assertEqual(words["滤水器"]["basis"], FILTER_BASIS)
        tokens = [t for p in data["paragraphs"] for s in p["sentences"] for t in s["tokens"]]
        # Each word token carries the source of its own gloss.
        self.assertTrue(all("defSource" in t for t in tokens if not t.get("p")))
        filters = [t for t in tokens if t.get("k") == "滤水器"]
        self.assertEqual({(t["def"], t["defSource"]) for t in filters}, {("water filter", "contextual")})
        self.assertTrue(all(t["basis"] == FILTER_BASIS for t in filters))
        self.assertEqual({t["defSource"] for t in tokens if t.get("k") == "厨房"}, {"dictionary"})
        self.assertEqual({t["defSource"] for t in tokens if t.get("k") == "叽萌"}, {"unknown"})

        report = json.loads(Path(assembled["report"]).read_text("utf-8"))
        self.assertEqual(report["definitionSources"],
                         {"dictionary": len(words) - 5, "contextual": 4, "glossary": 0,
                          "unknown": 1})
        glosses = {item["word"]: item for item in report["contextualGlosses"]}
        self.assertEqual(set(glosses), {"滤水器", "雪莉", "斯威夫特"})
        self.assertEqual((glosses["滤水器"]["basis"], glosses["滤水器"]["sentenceIds"]),
                         (FILTER_BASIS, ["p0s1", "p1s1"]))
        referent = report["identifiedReferents"][0]
        self.assertEqual((referent["word"], referent["basis"], referent["sentenceIds"]),
                         ("贝索斯", REFERENT_BASIS, ["p2s0", "p3s0"]))
        unknown = {item["word"]: item["sentenceIds"] for item in report["unknownDefinitions"]}
        self.assertEqual(unknown, {"叽萌": ["p1s0"]})

    def test_schema_addendum_rejects_inconsistent_provenance(self):
        base = {"simp": "滤水器", "trad": "濾水器", "py": "x", "countInText": 1, "hsk": None}
        cases = {
            "bad source": {**base, "def": skill.UNAVAILABLE, "defSource": "guess"},
            "unknown with def": {**base, "def": "water filter", "defSource": "unknown"},
            "contextual no basis": {**base, "def": skill.UNAVAILABLE, "defSource": "contextual"},
            "contextual def in entry": {**base, "def": "water filter", "defSource": "contextual",
                                        "basis": FILTER_BASIS},
            "basis on dictionary": {**base, "def": "x", "defSource": "dictionary",
                                    "basis": FILTER_BASIS},
        }
        for name, entry in cases.items():
            with self.subTest(name):
                data = {
                    "schemaVersion": 1, "textId": "t", "title": "t", "script": "simp",
                    "createdAt": "2026-01-01",
                    "stats": {"wordCount": 1, "uniqueWords": 1, "hskCoverage": {}},
                    "paragraphs": [{"sentences": [{"id": "p0s0", "translation": "", "tokens": [
                        {"t": "滤水器", "k": "滤水器", "py": "x", "def": "water filter",
                         "src": "claude"}]}]}],
                    "words": {"滤水器": entry},
                }
                self.assertTrue(validate_text_file(data))


from zh_preprocessor.glossary import Glossary, GlossaryError, load_rows  # noqa: E402

GLOSSARY_TSV = (
    "term\tkind\tpinyin\tenglish\tnote\tsource\n"
    "# A test domain glossary.\n"
    "嘰萌\tterm\tjīméng\tJimeng Charm\titem\thttps://example.org/wiki/Jimeng\n"
    "水槽\toverride\tshuǐcáo\tSink Station\tplace; CC-CEDICT has 水槽 = sink\tderived\n"
    "滤水器\tname\tlǜshuǐqì\tWater Filter\tname rows never gloss tokens\thttps://example.org/f\n"
    "水槽\tterm\tshuǐcáo\tSink\tdemoted below\thttps://example.org/s\n"
)


class GlossaryTests(unittest.TestCase):
    """Domain glossaries: the `glossary` defSource (PRD section 6, G1 and G4-G6)."""

    def setUp(self):
        self.fixture = Fixture()
        self.lexicon = Lexicon(FIXTURES / "dictionary-gaps-cedict.txt", self.fixture.hsk)
        self.path = self.fixture.root / "test-domain.tsv"
        # The last row would duplicate 水槽; tests that need a valid file drop it.
        self.path.write_text(GLOSSARY_TSV.rsplit("水槽\tterm", 1)[0], encoding="utf-8")
        self.glossary = Glossary([self.path])

    def tearDown(self):
        self.fixture.close()

    def write(self, text, name="other.tsv"):
        path = self.fixture.root / name
        path.write_text(text, encoding="utf-8")
        return path

    # --- loading --------------------------------------------------------------------------

    def test_loader_indexes_term_and_override_rows_by_simplified_key(self):
        self.assertEqual(set(self.glossary.rows), {"叽萌", "水槽"})  # 嘰萌 indexed as 叽萌
        row = self.glossary.get("叽萌")
        self.assertEqual((row.kind, row.english, row.line), ("term", "Jimeng Charm", 3))
        self.assertEqual(row.marker, {"file": "test-domain.tsv",
                                      "source": "https://example.org/wiki/Jimeng"})
        self.assertIsNone(self.glossary.get("滤水器"))  # name rows are translation-only

    def test_loader_rejects_malformed_rows(self):
        cases = {
            "duplicate": GLOSSARY_TSV,
            "no source": "雪莉\tterm\tx\tShirley\tnote\t\n",
            "bad kind": "雪莉\tnickname\tx\tShirley\tnote\tderived\n",
            "columns": "雪莉\tterm\tShirley\n",
            "not chinese": "Shirley\tterm\tx\tShirley\tnote\tderived\n",
            "punctuated term": "雪莉！\tterm\tx\tShirley\tnote\tderived\n",
            "no english": "雪莉\tterm\tx\t\tnote\tderived\n",
        }
        for name, text in cases.items():
            with self.subTest(name), self.assertRaises(GlossaryError):
                load_rows(self.write(text))
        with self.assertRaises(GlossaryError):
            Glossary([self.fixture.root / "missing.tsv"])
        # A name row is translation-only, so a full title may contain punctuation.
        self.assertEqual(len(load_rows(self.write("重大發明！\tname\tx\tBig Invention!\tq\tderived\n"))), 1)

    def test_term_in_two_glossaries_is_an_error(self):
        other = self.write("叽萌\tterm\tx\tJimeng\tnote\tderived\n")
        with self.assertRaises(GlossaryError):
            Glossary([self.path, other])

    # --- validation (G4) ------------------------------------------------------------------

    def check(self, word, fields, glossary="default"):
        tokens = [known("她"), known("发现"), {"t": word, "py": "x", **fields}]
        chunk = {"sentences": [{"id": "p0s0", "text": "她发现" + word}]}
        output = [{"id": "p0s0", "translation": "x", "tokens": tokens}]
        accepted, errors = skill.check_chunk_output(
            chunk, output, self.lexicon, None, self.glossary if glossary == "default" else glossary)
        return (accepted[0]["tokens"][2] if accepted else None), errors

    def test_glossary_term_gloss_is_accepted_and_records_its_source(self):
        token, errors = self.check("叽萌", {"def": "Jimeng Charm (item)", "defSource": "glossary"})
        self.assertEqual(errors, [])
        self.assertEqual(token["defSource"], "glossary")
        self.assertEqual(token["glossary"], self.glossary.get("叽萌").marker)

    def test_glossary_gloss_must_share_wording_and_take_no_basis(self):
        _, unrelated = self.check("叽萌", {"def": "lucky token", "defSource": "glossary"})
        self.assertIn("shares no word with its glossary english", " ".join(unrelated))
        _, placeholder = self.check("叽萌", {"def": skill.UNAVAILABLE, "defSource": "glossary"})
        self.assertIn("shares no word", " ".join(placeholder))
        _, with_basis = self.check("叽萌", {"def": "Jimeng", "defSource": "glossary",
                                            "basis": SURNAME_BASIS})
        self.assertIn('remove its "basis"', " ".join(with_basis))

    def test_glossary_term_cannot_be_tagged_contextual_or_unknown(self):
        cases = {
            "contextual": {"def": "Jimeng Charm", "defSource": "contextual",
                           "basis": {"kind": "sentence_context", "note": "glossary; 她发现"}},
            "unknown": {"def": skill.UNAVAILABLE, "defSource": "unknown"},
            "missing": {"def": "Jimeng Charm"},
        }
        for name, fields in cases.items():
            with self.subTest(name):
                _, errors = self.check("叽萌", fields)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('"defSource": "glossary"', errors[0])

    def test_glossary_source_needs_a_glossary_row(self):
        _, no_row = self.check("雪莉", {"def": "Shirley", "defSource": "glossary"})
        self.assertIn("not a term or override row", " ".join(no_row))
        _, no_glossary = self.check("叽萌", {"def": "Jimeng", "defSource": "glossary"}, None)
        self.assertIn("not a term or override row", " ".join(no_glossary))

    def test_term_in_cedict_stays_dictionary_but_override_wins(self):
        term = self.write("水槽\tterm\tx\tSink Station\tnote\tderived\n", "term.tsv")
        _, errors = self.check("水槽", {"def": "Sink Station", "defSource": "glossary"},
                               Glossary([term]))
        self.assertIn("CC-CEDICT wins", " ".join(errors))
        token, errors = self.check("水槽", {"def": "Sink Station", "defSource": "glossary"})
        self.assertEqual(errors, [])
        self.assertEqual(token["defSource"], "glossary")
        # An override may still be used in its CC-CEDICT sense, but not as contextual.
        self.assertEqual(self.check("水槽", {"def": "sink"})[1], [])
        _, contextual = self.check("水槽", {"def": "Sink Station", "defSource": "contextual",
                                            "basis": {"kind": "sentence_context",
                                                      "note": "她发现"}})
        self.assertIn('"defSource": "glossary"', " ".join(contextual))

    def test_override_missing_from_cedict_is_sent_straight_to_glossary(self):
        # Without a CC-CEDICT entry there is no dictionary sense to keep, so the first error
        # already names the glossary instead of suggesting unknown or contextual.
        override = self.write("雪莉\toverride\tx\tShirley Station\tnote\tderived\n", "o.tsv")
        _, errors = self.check("雪莉", {"def": "Shirley Station"}, Glossary([override]))
        self.assertEqual(len(errors), 1, errors)
        self.assertIn('"defSource": "glossary"', errors[0])

    def test_loader_accepts_a_byte_order_mark(self):
        bom = self.fixture.root / "bom.tsv"
        bom.write_text("\ufeff" + self.path.read_text("utf-8"), encoding="utf-8")
        self.assertEqual(set(Glossary([bom]).rows), {"叽萌", "水槽"})

    # --- prepare (G1), assemble and report (G5, G6) ---------------------------------------

    def prepare(self, **kwargs):
        options = {"output_dir": self.fixture.root / "out", "work_root": self.fixture.root / "work",
                   "cedict": FIXTURES / "dictionary-gaps-cedict.txt", "hsk": self.fixture.hsk}
        return skill.prepare(FIXTURES / "dictionary-gaps.txt", **(options | kwargs))

    def test_prepare_stores_glossaries_and_refuses_to_resume_with_others(self):
        work_dir = Path(self.prepare(glossaries=[self.path])["workDir"])
        manifest = json.loads((work_dir / skill.MANIFEST).read_text("utf-8"))
        self.assertEqual(manifest["glossaries"], [str(self.path.resolve())])
        self.assertTrue(self.prepare(glossaries=[self.path])["resumed"])
        other = self.write("雪莉\tterm\tx\tShirley\tnote\tderived\n", "names.tsv")
        work_dir = Path(self.prepare(glossaries=[self.path, other],
                                     work_root=self.fixture.root / "work2")["workDir"])
        resumed = self.prepare(glossaries=[other, self.path], work_root=self.fixture.root / "work2")
        self.assertTrue(resumed["resumed"])  # the same glossaries in another order
        with self.assertRaises(skill.SkillError):
            self.prepare()
        with self.assertRaises(skill.SkillError):
            self.prepare(glossaries=[self.write(GLOSSARY_TSV, "bad.tsv")],
                         work_root=self.fixture.root / "work2")

    def test_assemble_writes_glossary_provenance_and_report(self):
        work_dir = Path(self.prepare(glossaries=[self.path])["workDir"])
        chunk = json.loads(skill._chunk_path(work_dir, 1, "input").read_text("utf-8"))
        glossed = {"叽萌": {"def": "Jimeng Charm", "defSource": "glossary"},
                   "水槽": {"def": "Sink Station", "defSource": "glossary"}}
        output = []
        for sentence in chunk["sentences"]:
            tokens = []
            for token in sentence["tokens"]:
                t = token["t"]
                if "py" not in token:
                    tokens.append({"t": t})
                elif t == "一杯":
                    tokens += [known("一"), known("杯")]
                elif t in glossed:
                    tokens.append({"t": t, "py": "x", **glossed[t]})
                elif t in GAP_ANNOTATIONS:
                    tokens.append({"t": t, "py": "x", **DictionaryGapTests.annotated(t)})
                else:
                    tokens.append(known(t))
            output.append({"id": sentence["id"], "translation": "T.", "tokens": tokens})
        skill._chunk_path(work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        validation = skill.validate(work_dir, 1)
        self.assertEqual(validation["status"], "done", validation["errors"])

        assembled = skill.assemble(work_dir, no_quiz=True)
        self.assertEqual(assembled["definitionSources"]["glossary"], 2)
        self.assertEqual({item["word"]: item["file"] for item in assembled["glossaryTerms"]},
                         {"叽萌": "test-domain.tsv", "水槽": "test-domain.tsv"})
        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        self.assertEqual(validate_text_file(data), [])
        if shutil.which("node"):
            self.assertTrue(reader_validation(data)["ok"])
        # A missing word's entry is glossary; an override of a CC-CEDICT word keeps its
        # dictionary entry, and the glossary source lives on the tokens.
        jimeng = data["words"]["叽萌"]
        self.assertEqual((jimeng["defSource"], jimeng["def"]), ("glossary", skill.UNAVAILABLE))
        self.assertEqual(jimeng["glossary"],
                         {"file": "test-domain.tsv", "source": "https://example.org/wiki/Jimeng"})
        sink = data["words"]["水槽"]
        self.assertEqual((sink["defSource"], sink["def"]), ("dictionary", "sink"))
        self.assertNotIn("glossary", sink)
        tokens = [t for p in data["paragraphs"] for s in p["sentences"] for t in s["tokens"]]
        for key, source in (("叽萌", "https://example.org/wiki/Jimeng"), ("水槽", "derived")):
            for token in (t for t in tokens if t.get("k") == key):
                self.assertEqual(token["defSource"], "glossary")
                self.assertEqual(token["glossary"], {"file": "test-domain.tsv", "source": source})
        self.assertEqual({t["def"] for t in tokens if t.get("k") == "叽萌"}, {"Jimeng Charm"})
        report = json.loads(Path(assembled["report"]).read_text("utf-8"))
        terms = {item["word"]: item for item in report["glossaryTerms"]}
        self.assertEqual(terms["叽萌"]["sentenceIds"], ["p1s0"])
        self.assertEqual(terms["叽萌"]["source"], "https://example.org/wiki/Jimeng")

    def test_schema_addendum_checks_glossary_entries(self):
        base = {"simp": "叽萌", "trad": "嘰萌", "py": "x", "countInText": 1, "hsk": None}
        marker = {"file": "test-domain.tsv", "source": "derived"}
        cases = {
            "valid": ({**base, "def": skill.UNAVAILABLE, "defSource": "glossary",
                       "glossary": marker}, False),
            "no marker": ({**base, "def": skill.UNAVAILABLE, "defSource": "glossary"}, True),
            "empty source": ({**base, "def": skill.UNAVAILABLE, "defSource": "glossary",
                              "glossary": {"file": "a.tsv", "source": " "}}, True),
            "def in entry": ({**base, "def": "Jimeng", "defSource": "glossary",
                              "glossary": marker}, True),
            "marker on contextual": ({**base, "def": skill.UNAVAILABLE, "defSource": "contextual",
                                      "basis": SURNAME_BASIS, "glossary": marker}, True),
            "marker without source": ({**base, "def": skill.UNAVAILABLE, "glossary": marker}, True),
        }
        for name, (entry, invalid) in cases.items():
            with self.subTest(name):
                data = {
                    "schemaVersion": 1, "textId": "t", "title": "t", "script": "simp",
                    "createdAt": "2026-01-01",
                    "stats": {"wordCount": 1, "uniqueWords": 1, "hskCoverage": {}},
                    "paragraphs": [{"sentences": [{"id": "p0s0", "translation": "", "tokens": [
                        {"t": "叽萌", "k": "叽萌", "py": "x", "def": "Jimeng", "src": "claude"}]}]}],
                    "words": {"叽萌": entry},
                }
                self.assertEqual(bool(validate_text_file(data)), invalid, validate_text_file(data))


TRADITIONAL_KEY_CEDICT = (
    "# OpenCC keeps 著 and 砲 as they are; CC-CEDICT files these words under 着 and 炮.\n"
    "他 他 [ta1] /he/\n"
    "笑 笑 [xiao4] /to laugh/\n"
    "着 着 [zhao1] /variant of 著|着[zhao1]/\n"
    "著 着 [zhao2] /to touch/\n"
    "著 着 [zhe5] /aspect particle indicating action in progress/\n"
    "著 着 [zhuo2] /to wear (clothes)/\n"
    "著 著 [zhu4] /to make known/to write/book/\n"
    "接著 接着 [jie1 zhe5] /to continue/then/\n"
    "著作 著作 [zhu4 zuo4] /to write/literary work/\n"
    "砲彈 炮弹 [pao4 dan4] /artillery shell/\n"
    "張 张 [Zhang1] /surname Zhang/\n"
    "張 张 [zhang1] /sheet of paper/classifier for flat objects/\n"
    "沈 沈 [Shen3] /surname Shen/\n"
    "沈 沉 [chen2] /variant of 沉[chen2]/\n"
)


class TraditionalKeyTests(unittest.TestCase):
    """Traditional words reach their CC-CEDICT entry even when OpenCC converts them differently."""

    def setUp(self):
        self.fixture = Fixture()
        cedict = self.fixture.root / "traditional-keys.txt"
        cedict.write_text(TRADITIONAL_KEY_CEDICT, encoding="utf-8")
        self.lexicon = Lexicon(cedict, self.fixture.hsk)

    def tearDown(self):
        self.fixture.close()

    def test_traditional_headword_finds_the_entry_opencc_misses(self):
        self.assertEqual(self.lexicon.key("接著"), "接着")
        self.assertEqual(self.lexicon.key("砲彈"), "炮弹")
        self.assertEqual(self.lexicon.candidates("接著"), [{"py": "jiē zhe", "def": "to continue; then"}])
        annotated = self.lexicon.annotate("接著")
        self.assertEqual((annotated["k"], annotated["py"]), ("接着", "jiē zhe"))

    def test_words_opencc_already_converts_keep_their_key(self):
        self.assertEqual(self.lexicon.key("著作"), "著作")
        self.assertEqual(self.lexicon.key("他"), "他")
        self.assertEqual(self.lexicon.key("不在字典"), "不在字典")
        self.assertIsNone(self.lexicon.candidates("不在字典"))

    def test_ambiguous_character_offers_every_reading_and_pinyin_picks_the_key(self):
        readings = [candidate["py"] for candidate in self.lexicon.candidates("著")]
        self.assertEqual(readings, ["zhù", "zháo", "zhe", "zhuó"])
        self.assertEqual(self.lexicon.key("著"), "著")  # without pinyin, OpenCC's key stays
        self.assertEqual(self.lexicon.key("著", "zhe"), "着")
        self.assertEqual(self.lexicon.key("著", "zhù"), "著")
        self.assertEqual(self.lexicon.key("著", "zhe5"), "着")  # toneless fallback
        self.assertEqual(self.lexicon.key("沈"), "沈")
        self.assertEqual(self.lexicon.key("沈", "chén"), "沉")

    def test_skill_validation_keys_traditional_words_by_their_entry(self):
        chunk = {"sentences": [{"id": "p0s0", "text": "他接著笑著。"},
                               {"id": "p0s1", "text": "著作"}]}
        output = [
            {"id": "p0s0", "translation": "Then he kept laughing.", "tokens": [
                {"t": "他", "py": "tā", "def": "he"},
                {"t": "接著", "py": "jiēzhe", "def": "then"},
                {"t": "笑", "py": "xiào", "def": "to laugh"},
                {"t": "著", "py": "zhe", "def": "aspect particle"},
                {"t": "。"}]},
            {"id": "p0s1", "translation": "Literary work", "tokens": [
                {"t": "著作", "py": "zhùzuò", "def": "literary work"}]},
        ]
        accepted, errors = skill.check_chunk_output(chunk, output, self.lexicon)
        self.assertEqual(errors, [])
        keys = [token.get("k") for sentence in accepted for token in sentence["tokens"]]
        self.assertEqual(keys, ["他", "接着", "笑", "着", None, "著作"])

    def test_skill_rejects_a_gloss_from_the_other_reading_and_lists_all_readings(self):
        chunk = {"sentences": [{"id": "p0s0", "text": "笑著"}]}
        output = [{"id": "p0s0", "translation": "laughing", "tokens": [
            {"t": "笑", "py": "xiào", "def": "to laugh"},
            {"t": "著", "py": "zhe", "def": "book"}]}]
        errors = skill.check_chunk_output(chunk, output, self.lexicon)[1]
        self.assertEqual(len(errors), 1)
        self.assertIn("matches no CC-CEDICT sense", errors[0])
        self.assertIn("[zhe] aspect particle", errors[0])
        self.assertIn("[zhù]", errors[0])

    def test_gap_evidence_shows_the_particle_reading_of_著(self):
        parts = {part["part"]: part["candidates"] for part in skill.gap_evidence("笑著他", self.lexicon)}
        self.assertIn("著", parts)
        self.assertIn("zhe", [candidate["py"] for candidate in parts["著"]])

    def test_word_entry_uses_the_texts_reading_and_skips_cross_references(self):
        default = self.lexicon.word_entry("着")
        self.assertEqual((default["py"], default["def"], default["trad"]), ("zháo", "to touch", "著"))
        particle = self.lexicon.word_entry("着", "zhe")
        self.assertEqual(particle["py"], "zhe")
        self.assertEqual(particle["def"], "aspect particle indicating action in progress")
        self.assertEqual(particle["trad"], "著")

    def test_text_words_map_takes_the_most_used_reading(self):
        def annotate(sentence):
            return "", [
                {"t": "他", "k": "他", "py": "tā", "def": "he", "src": "claude"},
                {"t": "笑", "k": "笑", "py": "xiào", "def": "to laugh", "src": "claude"},
                {"t": "著", "k": "着", "py": "zhe", "def": "aspect particle", "src": "claude"},
            ], {}

        data, _, _ = build_text_file("他笑著", "Sample", "trad", annotate, self.lexicon)
        self.assertEqual(data["words"]["着"]["py"], "zhe")
        self.assertIn("aspect particle", data["words"]["着"]["def"])
        self.assertEqual(validate_text_file(data), [])

    def test_word_entry_prefers_a_common_word_unless_the_text_reads_a_name(self):
        self.assertEqual(self.lexicon.word_entry("张")["py"], "zhāng")
        self.assertEqual(self.lexicon.word_entry("张", "Zhāng")["def"], "surname Zhang")


    def test_sentence_initial_capital_does_not_make_a_name(self):
        def annotate(py):
            return lambda sentence: ("", [
                {"t": "张", "k": "张", "py": py, "def": "x", "src": "claude"},
                {"t": "笑", "k": "笑", "py": "xiào", "def": "to laugh", "src": "claude"},
            ], {})

        data, _, _ = build_text_file("张笑", "Sample", "simp", annotate("Zhāng"), self.lexicon)
        self.assertEqual(data["words"]["张"]["def"], "sheet of paper; classifier for flat objects")

        def name_later(sentence):
            return "", [
                {"t": "笑", "k": "笑", "py": "Xiào", "def": "to laugh", "src": "claude"},
                {"t": "张", "k": "张", "py": "Zhāng", "def": "Zhang", "src": "claude"},
            ], {}

        data, _, _ = build_text_file("笑张", "Sample", "simp", name_later, self.lexicon)
        self.assertEqual(data["words"]["张"]["def"], "surname Zhang")

    def test_word_entry_keeps_a_key_missing_from_cedict(self):
        # 砲彈 is a CC-CEDICT traditional headword, but a words-map key of 砲彈 is not 炮弹.
        entry = self.lexicon.word_entry("砲彈")
        self.assertEqual(entry["simp"], "砲彈")
        self.assertEqual(entry["def"], "[definition unavailable]")
        self.assertEqual(self.lexicon.word_entry("炮弹")["def"], "artillery shell")

    def test_traditional_glossary_term_matches_its_simplified_token(self):
        path = self.fixture.root / "terms.tsv"
        path.write_text("接著\toverride\tjiē zhe\tFollow-up Strike\tnote\tderived\n", "utf-8")
        glossary = Glossary([path], self.lexicon.key)
        self.assertIsNotNone(glossary.get("接着"))
        chunk = {"sentences": [{"id": "p0s0", "text": "他接着笑"}]}
        output = [{"id": "p0s0", "translation": "x", "tokens": [
            {"t": "他", "py": "tā", "def": "he"},
            {"t": "接着", "py": "jiēzhe", "def": "Follow-up Strike", "defSource": "glossary"},
            {"t": "笑", "py": "xiào", "def": "to laugh"}]}]
        accepted, errors = skill.check_chunk_output(chunk, output, self.lexicon, None, glossary)
        self.assertEqual(errors, [])
        self.assertEqual(accepted[0]["tokens"][1]["defSource"], "glossary")
        # The two spellings are one row, so writing both is a duplicate.
        path.write_text("接著\tterm\tx\tA\tn\tderived\n接着\tterm\tx\tB\tn\tderived\n", "utf-8")
        with self.assertRaises(GlossaryError):
            Glossary([path], self.lexicon.key)

    def test_assemble_rekeys_tokens_stored_by_an_older_version(self):
        source = self.fixture.root / "old.txt"
        source.write_text("他接著笑。\n\n接著他笑。", encoding="utf-8")
        cedict = self.fixture.root / "traditional-keys.txt"
        work_dir = Path(skill.prepare(
            source, output_dir=self.fixture.root / "out", work_root=self.fixture.root / "work",
            chunk_size=1, cedict=cedict, hsk=self.fixture.hsk)["workDir"])
        output = [{"id": "p0s0", "translation": "Then he laughed.", "tokens": [
            {"t": "他", "py": "tā", "def": "he"}, {"t": "接著", "py": "jiēzhe", "def": "then"},
            {"t": "笑", "py": "xiào", "def": "to laugh"}, {"t": "。"}]}]
        skill._chunk_path(work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(skill.validate(work_dir, 1)["status"], "done")
        # Simulate files written before keys followed CC-CEDICT: OpenCC left 接著 as is.
        for kind in ("result", "local"):
            path = skill._chunk_path(work_dir, 1 if kind == "result" else 2, kind)
            stored = json.loads(path.read_text("utf-8"))
            for sentence in stored:
                for token in sentence["tokens"]:
                    if token.get("t") == "接著":
                        token["k"] = "接著"
            path.write_text(json.dumps(stored, ensure_ascii=False), encoding="utf-8")
        manifest = json.loads((work_dir / skill.MANIFEST).read_text("utf-8"))
        manifest["chunks"][1]["status"] = "fallback"
        (work_dir / skill.MANIFEST).write_text(json.dumps(manifest, ensure_ascii=False), "utf-8")
        data = json.loads(Path(skill.assemble(work_dir, no_quiz=True)["json"]).read_text("utf-8"))
        self.assertNotIn("接著", data["words"])
        self.assertEqual(data["words"]["接着"]["countInText"], 2)


class MixedSourceTests(unittest.TestCase):
    """One word glossed from different sources in different sentences keeps each source."""

    def setUp(self):
        self.fixture = Fixture()
        self.lexicon = Lexicon(FIXTURES / "dictionary-gaps-cedict.txt", self.fixture.hsk)
        self.marker = {"file": "test-domain.tsv", "source": "derived"}

    def tearDown(self):
        self.fixture.close()

    def record(self, source, definition, sentence_id, **evidence):
        return {"t": "水槽", "def": definition, "source": source, "basis": evidence.get("basis"),
                "glossary": evidence.get("glossary"), "sentenceId": sentence_id}

    def test_override_used_in_both_senses_keeps_the_dictionary_entry(self):
        words = {"水槽": self.lexicon.word_entry("水槽")}
        records = {"水槽": [
            self.record("glossary", "Sink Station", "p0s0", glossary=self.marker),
            self.record("dictionary", "sink", "p1s0"),
        ]}
        report = skill._apply_provenance(words, self.lexicon, records)
        self.assertEqual((words["水槽"]["defSource"], words["水槽"]["def"]), ("dictionary", "sink"))
        self.assertNotIn("glossary", words["水槽"])
        self.assertEqual(report["definitionSources"],
                         {"dictionary": 1, "contextual": 0, "glossary": 1, "unknown": 0})
        self.assertEqual([item["sentenceIds"] for item in report["glossaryTerms"]], [["p0s0"]])

    def test_missing_word_lists_contextual_glosses_even_when_also_glossed(self):
        # A glossary row added partway through a run: earlier chunks stay contextual.
        words = {"叽萌": self.lexicon.word_entry("叽萌")}
        basis = {"kind": "sentence_context", "note": "朋友笑着说"}
        records = {"叽萌": [
            {**self.record("contextual", "cute (slang)", "p0s0", basis=basis), "t": "叽萌"},
            {**self.record("glossary", "Jimeng Charm", "p3s0", glossary=self.marker), "t": "叽萌"},
            {**self.record("unknown", skill.UNAVAILABLE, "p5s0"), "t": "叽萌"},
        ]}
        report = skill._apply_provenance(words, self.lexicon, records)
        self.assertEqual(words["叽萌"]["defSource"], "glossary")
        self.assertEqual(words["叽萌"]["def"], skill.UNAVAILABLE)
        self.assertEqual([item["sentenceIds"] for item in report["contextualGlosses"]], [["p0s0"]])
        self.assertEqual([item["sentenceIds"] for item in report["glossaryTerms"]], [["p3s0"]])
        self.assertEqual(report["unknownDefinitions"], [{"word": "叽萌", "sentenceIds": ["p5s0"]}])

    def test_schema_checks_token_provenance(self):
        def document(tokens, entry_source="dictionary", entry_def="sink"):
            return {
                "schemaVersion": 1, "textId": "t", "title": "t", "script": "simp",
                "createdAt": "2026-01-01",
                "stats": {"wordCount": len(tokens), "uniqueWords": 1, "hskCoverage": {}},
                "paragraphs": [{"sentences": [{"id": "p0s0", "translation": "", "tokens": tokens}]}],
                "words": {"水槽": {"simp": "水槽", "trad": "水槽", "py": "x", "def": entry_def,
                                  "countInText": len(tokens), "hsk": None,
                                  "defSource": entry_source}},
            }
        token = {"t": "水槽", "k": "水槽", "py": "x", "src": "claude"}
        glossary = {**token, "def": "Sink Station", "defSource": "glossary", "glossary": self.marker}
        dictionary = {**token, "def": "sink", "defSource": "dictionary"}
        self.assertEqual(validate_text_file(document([glossary, dictionary])), [])
        cases = {
            "glossary without marker": {**glossary, "glossary": None},
            "marker on dictionary": {**dictionary, "glossary": self.marker},
            "contextual without basis": {**token, "def": "sink", "defSource": "contextual"},
            "unknown with a gloss": {**token, "def": "sink", "defSource": "unknown"},
            "glossary without a gloss": {**glossary, "def": skill.UNAVAILABLE},
            "bad source": {**token, "def": "sink", "defSource": "guess"},
            "unhashable source": {**token, "def": "sink", "defSource": ["glossary"]},
            "basis without source": {**token, "def": "sink",
                                     "basis": {"kind": "components", "note": "水"}},
        }
        for name, bad in cases.items():
            with self.subTest(name):
                self.assertTrue(validate_text_file(document([bad])))
        # A dictionary gloss needs a dictionary entry to show beside it.
        mismatch = document([{**dictionary}], "glossary", skill.UNAVAILABLE)
        mismatch["words"]["水槽"]["glossary"] = self.marker
        self.assertTrue(validate_text_file(mismatch))


class EdgeWhitespaceTests(unittest.TestCase):
    """A sentence after a line break starts with "\\n"; tokens that drop it are repaired."""

    def setUp(self):
        self.fixture = Fixture()

    def tearDown(self):
        self.fixture.close()

    def test_dropped_leading_newline_is_restored(self):
        from zh_preprocessor.claude import AnnotationError, make_tokens

        self.assertEqual([s.text for s in split_sentences("我去。\n银行", 0)], ["我去。", "\n银行"])
        _, tokens = make_tokens("\n银行", "Bank", [{"t": "银行", "py": "yínháng", "def": "bank"}])
        self.assertEqual([token["t"] for token in tokens], ["\n", "银行"])
        self.assertTrue(tokens[0]["p"])
        with self.assertRaises(AnnotationError):  # only whitespace is ever added
            make_tokens("\n银行。", "Bank", [{"t": "银行", "py": "yínháng", "def": "bank"}])

    def test_skill_validation_accepts_tokens_without_the_newline(self):
        chunk = {"sentences": [{"id": "p0s1", "text": "\n我去银行。"}]}
        output = [{"id": "p0s1", "translation": "I go to the bank.", "tokens": [
            {"t": "我", "py": "wǒ", "def": "I"}, {"t": "去", "py": "qù", "def": "to go"},
            {"t": "银行", "py": "yínháng", "def": "bank"}, {"t": "。"}]}]
        accepted, errors = skill.check_chunk_output(chunk, output, self.fixture.lexicon)
        self.assertEqual(errors, [])
        self.assertEqual([t["t"] for t in accepted[0]["tokens"]], ["\n", "我", "去", "银行", "。"])


DRAFT_CEDICT = (
    "帶 带 [dai4] /band/belt/girdle/ribbon/tire/area/zone/region/CL:條|条[tiao2]/to wear/"
    "to carry/to take along/to bring/\n"
    "構成 构成 [gou4 cheng2] /to constitute/to form/\n"
    "構 构 [gou4] /to construct/\n"
    "成 成 [cheng2] /to succeed/\n"
    "熱議 热议 [re4 yi4] /heated debate/\n"
    "中 中 [zhong1] /within/among/in/\n"
    "的 的 [de5] /of/~'s (possessive particle)/\n"
    "中的 中的 [zhong4 di4] /to hit the target/\n"
    "后 后 [hou4] /empress/\n"
    "後 后 [hou4] /back/behind/after/\n"
    "麥克 麦克 [Mai4 ke4] /Mike/\n"
    "法 法 [fa3] /law/method/\n"
    "爾 尔 [er3] /thus/\n"
    "科 科 [ke1] /branch of study/\n"
    "來 来 [lai2] /to come/\n"
    "中華全國婦女聯合會 中华全国妇女联合会 [Zhong1 hua2 Quan2 guo2 Fu4 nu:3 Lian2 he2 hui4] "
    "/All-China Women's Federation/\n"
    "伊 伊 [yi1] /there/then/that/other/she/her/this/thee/he/\n"
    "科來 科来 [ke1 lai2] /test word/\n"
)
DRAFT_GLOSSARY = (
    "term\tkind\tpinyin\tenglish\tnote\tsource\n"
    "麥克勞德\tterm\tMàikèláodé\tMcCloud\tsurname\thttps://example.org/mccloud\n"
    "法爾科\tterm\tFǎ'ěrkē\tFalco\tcharacter\thttps://example.org/falco\n"
    "咕\tterm\tgū\tGoo\tone-character name\thttps://example.org/goo\n"
)


def draft_input(*tokens):
    """A chunk-input sentence: (text, in CC-CEDICT?) pairs; punctuation as plain strings."""
    built = []
    for token in tokens:
        if isinstance(token, str):
            built.append({"t": token})
        else:
            text, known_word = token
            built.append({"t": text, "py": "x", "candidates": [{"py": "x", "def": "x"}]
                          if known_word else None})
    return {"id": "p0s0", "text": "".join(t["t"] for t in built), "tokens": built}


class DraftAndSenseTests(unittest.TestCase):
    """`skill draft` pre-fills chunks; glosses are checked against every CC-CEDICT sense."""

    def setUp(self):
        self.fixture = Fixture()
        cedict = self.fixture.root / "draft-cedict.txt"
        cedict.write_text(DRAFT_CEDICT, encoding="utf-8")
        self.lexicon = Lexicon(cedict, self.fixture.hsk)
        path = self.fixture.root / "draft.tsv"
        path.write_text(DRAFT_GLOSSARY, encoding="utf-8")
        self.glossary = Glossary([path], self.lexicon.key)

    def tearDown(self):
        self.fixture.close()

    def draft(self, *tokens):
        pairs = skill.draft_sentence(draft_input(*tokens), self.lexicon, self.glossary)
        return [(token["t"], token.get("def"), token.get("defSource"), mark)
                for token, mark in pairs]

    def test_a_sense_past_the_display_cap_is_accepted(self):
        from zh_preprocessor.lexicon import MAX_SENSES

        self.assertGreater(len(self.lexicon.all_senses["带"]), MAX_SENSES)
        chunk = {"sentences": [{"id": "p0s0", "text": "帶"}]}
        output = [{"id": "p0s0", "translation": "bring", "tokens": [
            {"t": "帶", "py": "dài", "def": "to bring"}]}]
        self.assertEqual(skill.check_chunk_output(chunk, output, self.lexicon)[1], [])

    def test_a_rejected_gloss_lists_the_senses_past_the_cap(self):
        chunk = {"sentences": [{"id": "p0s0", "text": "帶"}]}
        output = [{"id": "p0s0", "translation": "x", "tokens": [
            {"t": "帶", "py": "dài", "def": "spaceship"}]}]
        errors = skill.check_chunk_output(chunk, output, self.lexicon)[1]
        self.assertEqual(len(errors), 1)
        self.assertIn("to bring", errors[0])

    def test_joined_pinyin(self):
        self.assertEqual(skill.joined_pinyin("xīng jì"), "xīngjì")
        self.assertEqual(skill.joined_pinyin("Fǎ ěr kē"), "Fǎ'ěrkē")
        self.assertEqual(skill.joined_pinyin("lù: jìng"), "lǜjìng")

    def test_gap_word_is_split_into_the_fewest_dictionary_words(self):
        self.assertEqual(self.draft(("帶構成", False), "。"), [
            ("帶", "band", None, "+"), ("構成", "to constitute", None, "+"), ("。", None, None, "")])

    def test_a_particle_is_not_swallowed_by_a_merge(self):
        self.assertEqual([t for t, *_ in self.draft(("熱議", True), ("中", True), ("的", True))],
                         ["熱議", "中", "的"])

    def test_glossary_term_absorbs_a_dictionary_word_beside_a_gap(self):
        drafted = self.draft(("麥克", True), ("勞德來", False))
        self.assertEqual(drafted[0], ("麥克勞德", "McCloud", "glossary", "G"))
        self.assertEqual(drafted[1][:2], ("來", "to come"))

    def test_glossary_term_rejoins_single_characters(self):
        self.assertEqual(self.draft(("法", True), ("爾", True), ("科", True)),
                         [("法爾科", "Falco", "glossary", "G")])

    def test_character_missing_from_cedict_is_drafted_unknown(self):
        self.assertEqual(self.draft(("嘰", False)), [("嘰", skill.UNAVAILABLE, "unknown", "!")])

    def test_traditional_token_takes_its_own_headword(self):
        self.assertEqual(self.draft(("後", True))[0][1], "back")

    def test_a_dictionary_word_longer_than_the_merge_limit_is_kept_whole(self):
        word = "中華全國婦女聯合會"
        self.assertGreater(len(word), skill.MAX_WORD_LENGTH)
        self.assertEqual(self.draft(("來", True), (word, True), "。"), [
            ("來", "to come", None, ""), (word, "All-China Women's Federation", None, ""),
            ("。", None, None, "")])

    def test_a_one_character_glossary_term_is_drafted_from_the_glossary(self):
        self.assertEqual(self.draft(("咕", False)), [("咕", "Goo", "glossary", "G")])

    def missed(self, *tokens):
        sentence = draft_input(*tokens)
        pairs = skill.draft_sentence(sentence, self.lexicon, self.glossary)
        return skill._missed_glossary_terms(sentence, pairs, self.lexicon, self.glossary)

    def test_a_glossary_term_inside_a_dictionary_word_is_reported(self):
        # jieba joined 科 to 來, so 法爾科 cannot be joined without breaking 科來.
        self.assertNotIn("G", [mark for *_, mark in self.draft(
            ("法", True), ("爾", True), ("科來", True))])
        missed = self.missed(("法", True), ("爾", True), ("科來", True))
        self.assertEqual(len(missed), 1, missed)
        self.assertIn('"法爾科"', missed[0])

    def test_a_joined_glossary_term_is_not_reported(self):
        self.assertEqual(self.missed(("法", True), ("爾", True), ("科", True)), [])
        self.assertEqual(self.missed(("麥克", True), ("勞德來", False)), [])

    def in_context_errors(self, sense, gloss="belt"):
        chunk = {"sentences": [{"id": "p0s0", "text": "熱議中帶來"}]}
        output = [{"id": "p0s0", "translation": "x", "tokens": [
            {"t": "熱議", "py": "rèyì", "def": "heated debate"},
            {"t": "中", "py": "zhōng", "def": "within"},
            {"t": "帶", "py": "dài", "def": gloss, "inContext": {
                "def": sense, "basis": {"kind": "sentence_context", "note": "熱議中"}}},
            {"t": "來", "py": "lái", "def": "to come"}]}]
        return skill.check_chunk_output(chunk, output, self.lexicon)[1]

    def test_an_in_context_sense_that_cedict_has_is_rejected(self):
        for sense in ("to bring", "Bring", " to  take along. ", "belt"):
            with self.subTest(sense):
                errors = self.in_context_errors(sense)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("CC-CEDICT already has", errors[0])

    def test_an_in_context_sense_sharing_a_word_with_a_sense_is_accepted(self):
        # "tire tread" shares "tire" with a sense but is not one, so it may be new.
        self.assertEqual(self.in_context_errors("tire tread"), [])

    def test_more_senses_lists_a_short_sense_inside_a_shown_one(self):
        # "he" occurs inside "there", "then", "she" and "thee", which the hint shows.
        chunk = {"sentences": [{"id": "p0s0", "text": "伊"}]}
        output = [{"id": "p0s0", "translation": "x", "tokens": [
            {"t": "伊", "py": "yī", "def": "spaceship"}]}]
        errors = skill.check_chunk_output(chunk, output, self.lexicon)[1]
        self.assertEqual(len(errors), 1)
        self.assertIn('More senses: ["he"]', errors[0])


class DraftCommandTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture()
        source = self.fixture.root / "input.txt"
        source.write_text("我去银行。今天我去。", encoding="utf-8")
        result = skill.prepare(source, output_dir=self.fixture.root / "out",
                               work_root=self.fixture.root / "work", chunk_size=5,
                               cedict=self.fixture.cedict, hsk=self.fixture.hsk)
        self.work_dir = Path(result["workDir"])

    def tearDown(self):
        self.fixture.close()

    def write(self, sentences):
        skill._chunk_path(self.work_dir, 1, "output").write_text(
            json.dumps(sentences, ensure_ascii=False), encoding="utf-8")

    def test_draft_passes_validation_and_fills_sentences_without_tokens(self):
        result = skill.draft(self.work_dir, 1)
        self.assertEqual(result["draftIssues"], [])
        self.assertIn("银行[yínháng: bank]", result["review"][0])
        self.write([{"id": "p0s0", "translation": "I go to the bank."},
                    {"id": "p0s1", "translation": "Today I go.", "tokens": [
                        {"t": "今天", "py": "jīntiān", "def": "today"},
                        {"t": "我", "py": "wǒ", "def": "me"}, {"t": "去", "py": "qù", "def": "to go"},
                        {"t": "。"}]}])
        self.assertEqual(skill.validate(self.work_dir, 1)["status"], "done")
        stored = json.loads(skill._chunk_path(self.work_dir, 1, "result").read_text("utf-8"))
        self.assertEqual([t["t"] for t in stored[0]["tokens"]], ["我", "去", "银行", "。"])
        self.assertEqual(stored[1]["tokens"][1]["def"], "me")  # written tokens win

    def test_draft_fills_sentences_in_the_wrapped_output_form(self):
        skill.draft(self.work_dir, 1)
        self.write({"sentences": [{"id": "p0s0", "translation": "I go to the bank."},
                                  {"id": "p0s1", "translation": "Today I go."}]})
        result = skill.validate(self.work_dir, 1)
        self.assertEqual(result["status"], "done", result.get("errors"))

    def test_sentence_without_tokens_and_no_draft_is_rejected(self):
        self.write([{"id": "p0s0", "translation": "I go to the bank."},
                    {"id": "p0s1", "translation": "Today I go."}])
        result = skill.validate(self.work_dir, 1)
        self.assertEqual(result["status"], "retry")


class DraftGapTests(unittest.TestCase):
    """A sentence with a dictionary gap may not take its tokens from the draft unread."""

    def setUp(self):
        self.fixture = Fixture()
        result = skill.prepare(
            FIXTURES / "dictionary-gaps.txt", output_dir=self.fixture.root / "out",
            work_root=self.fixture.root / "work", cedict=FIXTURES / "dictionary-gaps-cedict.txt",
            hsk=self.fixture.hsk,
        )
        self.work_dir = Path(result["workDir"])
        self.chunk = json.loads(skill._chunk_path(self.work_dir, 1, "input").read_text("utf-8"))
        self.result = skill.draft(self.work_dir, 1)

    def tearDown(self):
        self.fixture.close()

    def validate(self, written):
        """Write translations only, plus tokens for the sentence ids in `written`."""
        drafted = {item["id"]: item["tokens"] for item in json.loads(
            Path(self.result["draft"]).read_text("utf-8"))}
        output = [{"id": s["id"], "translation": "T.",
                   **({"tokens": drafted[s["id"]]} if s["id"] in written else {})}
                  for s in self.chunk["sentences"]]
        skill._chunk_path(self.work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        return skill.validate(self.work_dir, 1)

    def write(self, output):
        skill._chunk_path(self.work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        return skill.validate(self.work_dir, 1)

    def sentence(self, sentence_id):
        return next(s for s in self.chunk["sentences"] if s["id"] == sentence_id)

    def drafted(self, sentence_id):
        return next(item["tokens"] for item in json.loads(
            Path(self.result["draft"]).read_text("utf-8")) if item["id"] == sentence_id)

    def test_draft_names_the_gaps_to_confirm(self):
        expected = {s["id"]: skill._gap_words(s) for s in self.chunk["sentences"]
                    if skill._gap_words(s)}
        self.assertEqual(self.result["gapsToConfirm"], expected)
        self.assertEqual(self.result["gapsToConfirm"]["p0s0"][0], "雪莉")
        self.assertEqual(self.result["gapsToConfirm"]["p0s1"], ["滤水器"])

    def test_a_sentence_without_gaps_needs_no_tokens(self):
        # DraftCommandTests covers the whole flow; this is the rule on its own.
        sentence = {"id": "p0s0", "tokens": [
            {"t": "叽", "py": "jī", "candidates": None},  # one character: drafted unknown
            {"t": "水", "py": "shuǐ", "candidates": [{"py": "shuǐ", "def": "water"}]}]}
        self.assertEqual(skill._gap_words(sentence), [])

    def test_a_gap_sentence_without_tokens_is_rejected(self):
        result = self.validate(written=set())
        self.assertEqual(result["status"], "retry")
        gap_errors = [e for e in result["errors"] if "not confirmed" in e]
        self.assertEqual([e.split(":")[0] for e in gap_errors], list(self.result["gapsToConfirm"]))
        self.assertIn("雪莉", gap_errors[0])

    def test_written_tokens_satisfy_the_gap_rule(self):
        result = self.validate(written=set(self.result["gapsToConfirm"]))
        self.assertFalse([e for e in result["errors"] if "not confirmed" in e], result)

    def output(self, **items):
        """Translations for every sentence; `items` adds fields to the named sentence ids."""
        return [{"id": s["id"], "translation": "T.", **items.get(s["id"], {})}
                for s in self.chunk["sentences"]]

    def confirm_all_but(self, *skipped):
        return {sentence_id: {"keep": words}
                for sentence_id, words in self.result["gapsToConfirm"].items()
                if sentence_id not in skipped}

    def test_keep_confirms_the_drafts_split(self):
        result = self.write(self.output(**self.confirm_all_but()))
        self.assertEqual(result["status"], "done", result["errors"])

    def test_keep_must_name_a_gap_word_of_the_sentence(self):
        items = self.confirm_all_but("p0s0")
        items["p0s0"] = {"keep": [*self.result["gapsToConfirm"]["p0s0"], "厨房"]}
        result = self.write(self.output(**items))
        self.assertEqual(len(result["errors"]), 1, result["errors"])
        self.assertIn('"keep" names "厨房"', result["errors"][0])

    def test_a_short_fix_merges_tokens_and_confirms_the_gap(self):
        self.assertIn("雪", [t["t"] for t in self.drafted("p0s0")])
        items = self.confirm_all_but("p0s0")
        others = [w for w in self.result["gapsToConfirm"]["p0s0"] if w != "雪莉"]
        items["p0s0"] = {"keep": others, "fix": [{"t": "雪莉", "py": "Xuělì", "def": "female given name",
                                  "defSource": "contextual", "basis": {
                                      "kind": "components",
                                      "note": "莉: used in the transliteration of female names"}}]}
        result = self.write(self.output(**items))
        self.assertEqual(result["status"], "done", result["errors"])
        stored = json.loads(skill._chunk_path(self.work_dir, 1, "result").read_text("utf-8"))
        self.assertIn("雪莉", [t["t"] for t in stored[0]["tokens"]])

    def test_a_span_fix_replaces_a_run_with_several_tokens(self):
        tokens, ranges, errors = skill._apply_fixes("p0s0", [
            {"t": "一"}, {"t": "个人"}, {"t": "。"}], [{"span": "一个人", "tokens": [
                {"t": "一"}, {"t": "个"}, {"t": "人"}]}])
        self.assertEqual(errors, [])
        self.assertEqual([t["t"] for t in tokens], ["一", "个", "人", "。"])
        self.assertEqual(ranges, [(0, 3)])

    def test_a_fix_must_join_to_its_span(self):
        errors = skill._apply_fixes("p0s0", [{"t": "一"}, {"t": "个人"}], [
            {"span": "一个人", "tokens": [{"t": "一"}, {"t": "个"}]}])[2]
        self.assertIn("join to", errors[0])

    def test_a_fix_off_token_edges_is_rejected(self):
        errors = skill._apply_fixes("p0s0", [{"t": "静"}, {"t": "文选"}], [{"t": "静文"}])[2]
        self.assertIn("matches no run of whole draft tokens", errors[0])
        self.assertIn("静 | 文选", errors[0])

    def test_a_repeated_span_needs_n_or_all(self):
        tokens = [{"t": "更", "def": "x"}, {"t": "好"}, {"t": "更", "def": "x"}]
        errors = skill._apply_fixes("p0s0", tokens, [{"t": "更", "def": "more"}])[2]
        self.assertIn('add "n"', errors[0])
        second = skill._apply_fixes("p0s0", tokens, [{"t": "更", "def": "more", "n": 2}])[0]
        self.assertEqual([t["def"] for t in second if t["t"] == "更"], ["x", "more"])
        every = skill._apply_fixes("p0s0", tokens, [{"t": "更", "def": "more", "all": True}])[0]
        self.assertEqual([t["def"] for t in every if t["t"] == "更"], ["more", "more"])
        self.assertNotIn("all", every[0])

    def test_tokens_and_fix_together_are_rejected(self):
        items = self.confirm_all_but("p0s0")
        items["p0s0"] = {"tokens": self.drafted("p0s0"), "keep": ["雪莉"]}
        result = self.write(self.output(**items))
        self.assertTrue(any("not both" in e for e in result["errors"]), result["errors"])


class CarriedAnnotationTests(unittest.TestCase):
    """A word annotated in a validated chunk is pre-filled where it recurs in later chunks."""

    def setUp(self):
        self.fixture = Fixture()
        result = skill.prepare(
            FIXTURES / "dictionary-gaps.txt", output_dir=self.fixture.root / "out",
            work_root=self.fixture.root / "work", cedict=FIXTURES / "dictionary-gaps-cedict.txt",
            hsk=self.fixture.hsk, chunk_size=2,
        )
        self.work_dir = Path(result["workDir"])
        first = skill.draft(self.work_dir, 1)
        name = {"t": "雪莉", "py": "Xuělì", "def": "female given name", "defSource": "contextual",
                "basis": {"kind": "components",
                          "note": "莉: used in the transliteration of female names"}}
        output = []
        for sentence_id in [s["id"] for s in json.loads(skill._chunk_path(
                self.work_dir, 1, "input").read_text("utf-8"))["sentences"]]:
            words = first["gapsToConfirm"].get(sentence_id, [])
            item = {"id": sentence_id, "translation": "T.",
                    "keep": [w for w in words if w != "雪莉"]}
            if "雪莉" in words:
                item["fix"] = [name]
            output.append(item)
        skill._chunk_path(self.work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        self.assertEqual(skill.validate(self.work_dir, 1)["status"], "done")

    def tearDown(self):
        self.fixture.close()

    def chunk_with(self, word):
        manifest = skill._load_manifest(self.work_dir)
        for chunk in manifest["chunks"][1:]:
            data = json.loads(skill._chunk_path(self.work_dir, chunk["number"], "input")
                              .read_text("utf-8"))
            for sentence in data["sentences"]:
                if word in sentence["text"]:
                    return chunk["number"], sentence["id"]
        self.fail(f"{word} recurs in no later chunk")

    def test_a_contextual_name_is_carried_and_confirms_its_gap(self):
        number, sentence_id = self.chunk_with("雪莉")
        result = skill.draft(self.work_dir, number)
        line = next(line for line in result["review"] if line.startswith(sentence_id))
        self.assertIn("C雪莉[Xuělì: female given name]", line)
        self.assertNotIn("雪莉", result["gapsToConfirm"].get(sentence_id, []))
        self.assertEqual(result["draftIssues"], [])

    def test_a_kept_split_is_not_carried(self):
        manifest = skill._load_manifest(self.work_dir)
        carried = skill._carried_annotations(self.work_dir, manifest, 2)
        self.assertEqual(list(carried), ["雪莉"])
        self.assertNotIn("src", carried["雪莉"])
        self.assertNotIn("k", carried["雪莉"])


SINK_SENSE = {"def": "housing for the filter", "basis": {
    "kind": "sentence_context", "note": "followed by 下面的滤水器 (the filter beneath it)"}}


class InContextTests(unittest.TestCase):
    """inContext: a sense the text uses that a dictionary word's CC-CEDICT senses lack."""

    def setUp(self):
        self.fixture = Fixture()
        self.lexicon = Lexicon(FIXTURES / "dictionary-gaps-cedict.txt", self.fixture.hsk)

    def tearDown(self):
        self.fixture.close()

    def check(self, sink=None, filter_token=None, glossary=None):
        """Validate GAP_SENTENCE with the given 水槽 and 滤水器 tokens; return (accepted, errors)."""
        tokens = [known(t) for t in ("她", "发现")]
        tokens.append(sink or known("水槽"))
        tokens += [known("下面"), known("的")]
        tokens.append(filter_token or gap_token(
            "滤水器", "water filter", defSource="contextual", basis=FILTER_BASIS))
        tokens += [known("坏"), known("了"), {"t": "。"}]
        chunk = {"sentences": [{"id": "p0s0", "text": GAP_SENTENCE}]}
        output = [{"id": "p0s0", "translation": "T.", "tokens": tokens}]
        return skill.check_chunk_output(chunk, output, self.lexicon, glossary=glossary)

    def sink(self, **sense):
        return gap_token("水槽", "sink", inContext={**SINK_SENSE, **sense})

    def test_valid_sense_is_kept_beside_the_dictionary_gloss(self):
        accepted, errors = self.check(self.sink())
        self.assertEqual(errors, [])
        token = next(t for t in accepted[0]["tokens"] if t["t"] == "水槽")
        self.assertEqual((token["def"], token["defSource"]), ("sink", "dictionary"))
        self.assertEqual(token["inContext"], SINK_SENSE)

    def test_dictionary_gloss_is_still_checked(self):
        bad = gap_token("水槽", "garage", inContext=SINK_SENSE)
        errors = self.check(bad)[1]
        self.assertTrue(any("matches no CC-CEDICT sense" in e for e in errors), errors)

    def test_only_dictionary_words_take_a_sense(self):
        filter_token = gap_token("滤水器", "water filter", defSource="contextual",
                                 basis=FILTER_BASIS, inContext=SINK_SENSE)
        errors = self.check(filter_token=filter_token)[1]
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("only a CC-CEDICT word", errors[0])

    def test_malformed_senses_are_rejected(self):
        cases = {
            "not an object": "housing",
            "extra key": {**SINK_SENSE, "source": "x"},
            "no def": {"basis": SINK_SENSE["basis"]},
            "placeholder": {**SINK_SENSE, "def": skill.UNAVAILABLE},
            "same as gloss": {**SINK_SENSE, "def": "Sink"},
            "too long": {**SINK_SENSE, "def": " ".join(["word"] * 13)},
            "no basis": {"def": "housing"},
            "empty note": {**SINK_SENSE, "basis": {"kind": "sentence_context", "note": " "}},
        }
        for name, sense in cases.items():
            with self.subTest(name):
                errors = self.check(gap_token("水槽", "sink", inContext=sense))[1]
                self.assertTrue(errors, name)
                self.assertTrue(all("水槽" in e for e in errors), errors)

    def test_a_sense_without_def_or_basis_is_reported_as_malformed(self):
        for sense in ({"def": "housing"}, {"basis": SINK_SENSE["basis"]}):
            with self.subTest(sense):
                errors = self.check(gap_token("水槽", "sink", inContext=sense))[1]
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("malformed inContext", errors[0])

    def test_only_sentence_context_is_accepted_as_basis(self):
        for kind in ("identified_referent", "components", "transparent_compound", "intuition"):
            with self.subTest(kind):
                sense = {**SINK_SENSE, "basis": {"kind": kind, "note": "下面的滤水器"}}
                errors = self.check(gap_token("水槽", "sink", inContext=sense))[1]
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('must be "sentence_context"', errors[0])

    def test_note_must_quote_the_text(self):
        for note in ("a common fixture", "水槽 is a sink"):
            with self.subTest(note):
                sense = {**SINK_SENSE, "basis": {"kind": "sentence_context", "note": note}}
                errors = self.check(gap_token("水槽", "sink", inContext=sense))[1]
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("quotes nothing from the text", errors[0])

    def test_an_override_row_gives_the_sense_instead(self):
        path = self.fixture.root / "test-domain.tsv"
        path.write_text(GLOSSARY_TSV.rsplit("水槽\tterm", 1)[0], encoding="utf-8")
        errors = self.check(self.sink(), glossary=Glossary([path]))[1]
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("glossary override row", errors[0])

    def test_a_term_row_for_a_dictionary_word_still_allows_a_sense(self):
        # CC-CEDICT wins over a "term" row, so the glossary gives no sense for the word.
        path = self.fixture.root / "test-domain.tsv"
        path.write_text(GLOSSARY_TSV.split("\n", 1)[0] + "\n"
                        "水槽\tterm\tshuǐcáo\tSink Station\tplace\thttps://example.org/s\n",
                        encoding="utf-8")
        accepted, errors = self.check(self.sink(), glossary=Glossary([path]))
        self.assertEqual(errors, [])
        token = next(t for t in accepted[0]["tokens"] if t["t"] == "水槽")
        self.assertEqual(token["inContext"], SINK_SENSE)

    def test_a_misfiled_glossary_source_gets_no_contextual_advice(self):
        sink = gap_token("水槽", "sink", defSource="glossary", inContext=SINK_SENSE)
        errors = self.check(sink)[1]
        self.assertTrue(errors)
        self.assertFalse(any("only a CC-CEDICT word" in e for e in errors), errors)

    def test_schema_rejects_a_misplaced_or_malformed_sense(self):
        def document(token):
            return {
                "schemaVersion": 1, "textId": "t", "title": "t", "script": "simp",
                "createdAt": "2026-01-01",
                "stats": {"wordCount": 1, "uniqueWords": 1, "hskCoverage": {}},
                "paragraphs": [{"sentences": [{"id": "p0s0", "translation": "", "tokens": [
                    {"t": "水槽", "k": "水槽", "py": "x", "src": "claude", **token}]}]}],
                "words": {"水槽": {"simp": "水槽", "trad": "水槽", "py": "x", "def": "sink",
                                  "countInText": 1, "hsk": None, "defSource": "dictionary"}},
            }
        good = {"def": "sink", "defSource": "dictionary", "inContext": SINK_SENSE}
        self.assertEqual(validate_text_file(document(good)), [])
        cases = {
            "contextual token": {**good, "defSource": "contextual",
                                 "basis": SINK_SENSE["basis"]},
            "no source": {"def": "sink", "inContext": SINK_SENSE},
            "referent basis": {**good, "inContext": {**SINK_SENSE, "basis": REFERENT_BASIS}},
            "extra key": {**good, "inContext": {**SINK_SENSE, "x": 1}},
        }
        for name, token in cases.items():
            with self.subTest(name):
                self.assertTrue(validate_text_file(document(token)))

    def test_assemble_keeps_the_sense_and_lists_it_for_review(self):
        result = skill.prepare(
            FIXTURES / "dictionary-gaps.txt", output_dir=self.fixture.root / "out",
            work_root=self.fixture.root / "work", cedict=FIXTURES / "dictionary-gaps-cedict.txt",
            hsk=self.fixture.hsk,
        )
        work_dir = Path(result["workDir"])
        chunk = json.loads(skill._chunk_path(work_dir, 1, "input").read_text("utf-8"))
        output = []
        for sentence in chunk["sentences"]:
            tokens = []
            for token in sentence["tokens"]:
                t = token["t"]
                if "py" not in token:
                    tokens.append({"t": t})
                elif t == "一杯":
                    tokens += [known("一"), known("杯")]
                elif t == "水槽":
                    tokens.append(self.sink())
                elif t in GAP_ANNOTATIONS:
                    default_def, source, basis = GAP_ANNOTATIONS[t]
                    tokens.append(gap_token(t, default_def, defSource=source,
                                            **({"basis": basis} if basis else {})))
                else:
                    tokens.append(known(t))
            output.append({"id": sentence["id"], "translation": "T.", "tokens": tokens})
        skill._chunk_path(work_dir, 1, "output").write_text(
            json.dumps(output, ensure_ascii=False), encoding="utf-8")
        validation = skill.validate(work_dir, 1)
        self.assertEqual(validation["status"], "done", validation["errors"])

        assembled = skill.assemble(work_dir, no_quiz=True)
        self.assertEqual(assembled["inContextGlosses"],
                         [{"word": "水槽", "dictionaryDef": "sink", "def": "housing for the filter"}])
        report = json.loads(Path(assembled["report"]).read_text("utf-8"))
        self.assertEqual(report["inContextGlosses"][0]["basis"], SINK_SENSE["basis"])
        self.assertEqual(report["inContextGlosses"][0]["sentenceIds"], ["p0s1"])
        # A dictionary word with a context sense is still counted as dictionary only.
        self.assertEqual(report["definitionSources"]["contextual"], 4)

        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        self.assertEqual(validate_text_file(data), [])
        self.assertEqual(data["words"]["水槽"]["defSource"], "dictionary")
        self.assertNotIn("inContext", data["words"]["水槽"])
        sinks = [t for p in data["paragraphs"] for s in p["sentences"] for t in s["tokens"]
                 if t.get("k") == "水槽"]
        self.assertEqual([t.get("inContext") for t in sinks], [SINK_SENSE])
        if shutil.which("node"):
            checked = reader_validation(data)
            self.assertTrue(checked["ok"])
            sink = next(t for p in checked["data"]["paragraphs"] for s in p["sentences"]
                        for t in s["tokens"] if t.get("k") == "水槽")
            self.assertEqual(sink["inContext"], SINK_SENSE)


def _quiz_question(answer: int = 0, kind: str = "main_idea") -> dict:
    return {"kind": kind, "q": "这篇短文主要讲了什么？",
            "options": ["甲", "乙", "丙", "丁"], "answer": answer}


def _text_with_quiz(quiz) -> dict:
    return {
        "schemaVersion": 1, "textId": "t", "title": "t", "script": "simp",
        "createdAt": "2026-01-01",
        "stats": {"wordCount": 1, "uniqueWords": 1, "hskCoverage": {"1": 1.0}},
        "paragraphs": [{"sentences": [{"id": "p0s0", "translation": "", "tokens": [
            {"t": "我", "k": "我", "py": "wǒ", "def": "I", "src": "claude"}]}]}],
        "words": {"我": {"simp": "我", "trad": "我", "py": "wǒ", "def": "I",
                         "countInText": 1, "hsk": "1"}},
        "quiz": quiz,
    }


class QuizSchemaTests(unittest.TestCase):
    def valid_quiz(self) -> dict:
        return {"level": "HSK3", "questions": [
            _quiz_question(1, "main_idea"), _quiz_question(3, "inference"),
            _quiz_question(0, "vocabulary")]}

    def test_accepts_a_well_formed_quiz_and_a_file_without_one(self):
        self.assertEqual(validate_text_file(_text_with_quiz(self.valid_quiz())), [])
        data = _text_with_quiz(None)
        del data["quiz"]
        self.assertEqual(validate_text_file(data), [])

    def test_rejects_malformed_quizzes(self):
        def changed(edit):
            quiz = self.valid_quiz()
            edit(quiz)
            return quiz

        first = lambda quiz: quiz["questions"][0]  # noqa: E731
        cases = {
            "not an object": [],
            "extra field": changed(lambda q: q.update(plan={})),
            "empty level": changed(lambda q: q.update(level=" ")),
            "too few": changed(lambda q: q["questions"].pop()),
            "too many": changed(lambda q: q["questions"].extend([_quiz_question()] * 3)),
            "bad kind": changed(lambda q: first(q).update(kind="recall")),
            "empty stem": changed(lambda q: first(q).update(q="")),
            "three options": changed(lambda q: first(q)["options"].pop()),
            "empty option": changed(lambda q: first(q)["options"].__setitem__(2, " ")),
            "duplicate options": changed(lambda q: first(q)["options"].__setitem__(1, "甲")),
            "answer out of range": changed(lambda q: first(q).update(answer=4)),
            "answer as letter": changed(lambda q: first(q).update(answer="B")),
            "answer as bool": changed(lambda q: first(q).update(answer=True)),
            "missing answer": changed(lambda q: first(q).pop("answer")),
        }
        for name, quiz in cases.items():
            with self.subTest(name):
                self.assertTrue(validate_text_file(_text_with_quiz(quiz)))


def _good_quiz() -> dict:
    return {
        "plan": {"ideas": ["作者常去银行", "作者今天也出门了"], "keyWords": ["银行", "今天"]},
        "questions": [
            {"kind": "main_idea", "q": "这段话主要说了什么？",
             "options": ["作者常常去一个地方办事", "作者一直不喜欢出门", "作者每天在家里工作", "作者想去商店买东西"],
             "answer": 0},
            {"kind": "inference", "q": "从这段话看，作者去那个地方是因为什么？",
             "options": ["朋友在那里等他", "他要去那里上课", "他有事要办", "那里有好吃的"],
             "answer": 2},
            {"kind": "vocabulary", "q": "“银行”是做什么的地方？",
             "options": ["吃饭的地方", "看病的地方", "上课的地方", "存钱的地方"],
             "answer": 3},
        ],
    }


SIMP_SOURCE = "我去银行。今天我去。\n\n我去银行。"


class QuizCheckTests(unittest.TestCase):
    def check(self, quiz, source=SIMP_SOURCE, script="simp"):
        return skill.check_quiz(quiz, source, script)

    def changed(self, edit):
        quiz = _good_quiz()
        edit(quiz)
        return quiz

    def test_accepts_a_good_quiz(self):
        self.assertEqual(self.check(_good_quiz()), ([], []))

    def test_rejects_quizzes_that_break_a_rule(self):
        def question(n):
            return lambda quiz: quiz["questions"][n]

        cases = {
            "shape": ({"questions": []}, "exactly plan and questions"),
            "too few ideas": (self.changed(lambda q: q["plan"].update(ideas=["x"])), "plan.ideas"),
            "key word not in text": (
                self.changed(lambda q: q["plan"].update(keyWords=["银行", "邮局"])), "邮局"),
            "structure": (self.changed(lambda q: question(0)(q)["options"].pop()), "4 non-empty"),
            "kind mix": (self.changed(lambda q: question(2)(q).update(kind="inference")),
                         "0 vocabulary"),
            "same position": (self.changed(lambda q: [x.update(answer=0) for x in q["questions"]]
                                           and [x.update(options=["存钱的地方", "甲", "乙", "丙"])
                                                for x in q["questions"][2:]]),
                              "vary its position"),
            "no Chinese": (self.changed(lambda q: question(0)(q)["options"].__setitem__(1, "...")),
                           "has no Chinese"),
            "Latin": (self.changed(lambda q: question(0)(q)["options"].__setitem__(1, "他去ATM")),
                      "Latin text"),
            "other script": (self.changed(lambda q: question(0)(q).update(q="這段話主要說了什麼？")),
                             "traditional characters"),
            "all of the above": (
                self.changed(lambda q: question(1)(q)["options"].__setitem__(0, "以上都对")),
                "all/none"),
            "answer in stem": (self.changed(lambda q: question(2)(q).update(q="“银行”是存钱的地方吗？")),
                               "its own correct option"),
            "answer in another stem": (
                self.changed(lambda q: question(0)(q).update(q="这段话里，什么是存钱的地方？")),
                "appears in question 1"),
            "vocabulary without key word": (
                self.changed(lambda q: question(2)(q).update(q="“邮局”是做什么的地方？")),
                "names none of plan.keyWords"),
        }
        for name, (quiz, message) in cases.items():
            with self.subTest(name):
                errors, _ = self.check(quiz)
                self.assertTrue(any(message in error for error in errors), errors)

    def test_warns_about_copied_text_and_a_long_correct_option(self):
        quiz = self.changed(lambda q: q["questions"][0]["options"].__setitem__(
            0, "我去银行。今天我去。我去银行"))
        errors, warnings = self.check(quiz)
        self.assertEqual(errors, [])
        self.assertTrue(any("copies" in warning for warning in warnings), warnings)
        self.assertTrue(any("much longer" in warning for warning in warnings), warnings)

    def test_script_check_allows_characters_the_text_itself_uses(self):
        self.assertEqual(skill._wrong_script("去银行", "trad", "去銀行"), ["银"])
        self.assertEqual(skill._wrong_script("去银行", "trad", "银"), [])
        self.assertEqual(skill._wrong_script("去銀行", "mixed", ""), [])

    def test_quiz_level(self):
        levels = {"我": "1", "去": "1", "银行": "3", "今天": None, "很": "1", "难": "5"}
        self.assertEqual(skill.quiz_level({"我": 3, "去": 3, "银行": 2, "今天": 9}, levels), "HSK3")
        self.assertEqual(skill.quiz_level({"很": 9, "难": 1}, levels), "HSK1")
        self.assertEqual(skill.quiz_level({"很": 8, "难": 2}, levels), "HSK5")
        self.assertEqual(skill.quiz_level({"今天": 4}, levels), "HSK7-9")


class QuizWorkflowTests(unittest.TestCase):
    setUp = SkillTests.setUp
    tearDown = SkillTests.tearDown
    _prepare = SkillTests._prepare
    _write = SkillTests._write
    _good_output = SkillTests._good_output
    _complete = SkillTests._complete

    def _write_quiz(self, work_dir, quiz):
        (work_dir / skill.QUIZ_FILE).write_text(json.dumps(quiz, ensure_ascii=False), "utf-8")

    def test_info_waits_for_chunks_and_reports_level_and_paths(self):
        work_dir, _ = self._prepare()
        with self.assertRaises(skill.SkillError):
            skill.quiz_info(work_dir)
        self._complete(work_dir)
        info = skill.quiz_info(work_dir)
        self.assertEqual((info["level"], info["script"], info["status"]), ("HSK3", "simp", "pending"))
        self.assertEqual(info["output"], str(work_dir / "quiz.json"))

    def test_checked_quiz_is_assembled_with_level_and_listed_for_review(self):
        work_dir, _ = self._prepare()
        self._complete(work_dir)
        with self.assertRaises(skill.SkillError):
            skill.assemble(work_dir)
        self._write_quiz(work_dir, _good_quiz())
        self.assertEqual(skill.main(["quiz", str(work_dir), "--check"]), 0)
        assembled = skill.assemble(work_dir)
        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        self.assertEqual(data["quiz"], {"level": "HSK3", "questions": _good_quiz()["questions"]})
        self.assertEqual(validate_text_file(data), [])
        if shutil.which("node"):
            checked = reader_validation(data)
            self.assertTrue(checked["ok"])
            self.assertEqual(checked["data"]["quiz"], data["quiz"])
        review = assembled["quiz"]
        self.assertEqual(review["plan"], _good_quiz()["plan"])
        self.assertEqual([q["answer"] for q in review["questions"]], ["A", "C", "D"])
        self.assertEqual(review["questions"][0]["options"][1], "B. 作者一直不喜欢出门")
        report = json.loads(Path(assembled["report"]).read_text("utf-8"))
        self.assertEqual(report["quiz"], review)

    def test_failed_quiz_needs_no_quiz_to_assemble(self):
        work_dir, _ = self._prepare()
        self._complete(work_dir)
        bad = _good_quiz()
        bad["questions"][2]["kind"] = "inference"
        self._write_quiz(work_dir, bad)
        self.assertEqual(skill.main(["quiz", str(work_dir), "--check"]), 1)
        self.assertEqual(skill.quiz_check(work_dir)["status"], "retry")
        result = skill.quiz_check(work_dir)
        self.assertEqual((result["status"], result["retriesRemaining"]), ("failed", 0))
        with self.assertRaises(skill.SkillError):
            skill.assemble(work_dir)
        assembled = skill.assemble(work_dir, no_quiz=True)
        data = json.loads(Path(assembled["json"]).read_text("utf-8"))
        self.assertNotIn("quiz", data)
        self.assertIsNone(assembled["quiz"])

    def test_a_revised_quiz_replaces_the_checked_one(self):
        work_dir, _ = self._prepare()
        self._complete(work_dir)
        self._write_quiz(work_dir, _good_quiz())
        self.assertEqual(skill.quiz_check(work_dir)["status"], "done")
        revised = _good_quiz()
        revised["questions"][0]["q"] = "这段话主要讲了什么？"
        self._write_quiz(work_dir, revised)
        self.assertEqual(skill.quiz_check(work_dir)["status"], "done")
        data = json.loads(Path(skill.assemble(work_dir)["json"]).read_text("utf-8"))
        self.assertEqual(data["quiz"]["questions"][0]["q"], "这段话主要讲了什么？")
        # A failing revision removes the checked quiz rather than keeping a stale one.
        revised["questions"][0]["options"].pop()
        self._write_quiz(work_dir, revised)
        self.assertEqual(skill.quiz_check(work_dir)["status"], "retry")
        with self.assertRaises(skill.SkillError):
            skill.assemble(work_dir, overwrite=True)
