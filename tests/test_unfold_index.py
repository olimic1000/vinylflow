"""Index-track (umbrella) parts: serialized for the UI and taggable per part position."""
import json
from pathlib import Path
from types import SimpleNamespace

import discogs_client

from backend.api import _serialize_release
from metadata_handler import DiscogsRelease, MetadataHandler, TagSet
from tests.test_pipeline import session  # noqa: F401  (fixture used by the pipeline test)
from tests.test_tagging import FakeFlacAudio, FakeId3Audio

SEQ = "sequential_disc_per_lp"
WORK = "Symphony No. 9 In E Minor, Op. 95 'From The New World'"


class FakeTrack:
    def __init__(self, vinyl_number):
        self.vinyl_number = vinyl_number


def raw(position, title, duration="", type_="track", sub_tracks=None, artists=()):
    data = {"position": position, "type_": type_, "title": title, "duration": duration}
    if sub_tracks is not None:
        data["sub_tracks"] = sub_tracks
    return SimpleNamespace(data=data, position=position, title=title, duration=duration,
                           artists=list(artists), credits=[])


def symphony(genres=("Classical",)):
    movements = [("A1", "I. Adagio - Allegro Molto", "9:30"), ("A2", "II. Largo", "11:40"),
                 ("B1", "III. Scherzo", "8:10"), ("B2", "IV. Allegro Con Fuoco", "11:20")]
    index = raw("", WORK, "", "index", [
        {"position": p, "type_": "track", "title": t, "duration": d} for p, t, d in movements])
    return DiscogsRelease(SimpleNamespace(
        id=424244, title="Dvorak: New World", year=1960, artists=[SimpleNamespace(
            name="Antonín Dvořák", data={"name": "Antonín Dvořák"}, join="", anv="")],
        labels=[], formats=[], images=[], data={"genres": list(genres), "extraartists": []},
        tracklist=[index]))


def tenCC():
    data = json.loads((Path(__file__).parent / "fixtures" / "discogs_release_848848.json").read_text())
    rel = discogs_client.Release(discogs_client.Client("VinylFlow-tests"), data)
    rel.refresh = lambda *_: (_ for _ in ()).throw(AssertionError("must not fetch"))
    return DiscogsRelease(rel)


def tags(release, position, split, numbering=SEQ):
    return MetadataHandler(discogs_token="", user_agent="")._build_tag_set(
        FakeTrack(position), release, None, numbering, split)


def test_serialize_adds_parts_for_umbrella_only():
    out = _serialize_release(tenCC())["tracks"]
    assert "parts" not in out[0]
    assert [p["position"] for p in out[-1]["parts"]] == ["B4", "B5", "B6"]
    first = out[-1]["parts"][0]
    assert first["title"] == "Reminisce And Speculation" and first["position"] == "B4"
    # the duration is the part's own, as the fixture lists it (not the umbrella's total)
    fixture_part = tenCC().tracks[-1].parts[0]
    assert first["duration"] == fixture_part["duration"] != ""
    assert first["duration"] != out[-1]["duration"]


def test_part_position_resolves_to_work_movement_title():
    rel = tenCC()
    t = tags(rel, "B5", ["B4"])
    assert t.title == "Feel The Benefit: A Latin Break" and t.work == "Feel The Benefit"
    assert t.vinyl_position == "B5"
    # a part that already starts with the work's title keeps its own title
    assert tags(rel, "B6", ["B4"]).title == "Feel The Benefit"


def test_unfolded_numbering_is_sequential_and_folded_is_unchanged():
    rel = tenCC()
    split = ["B4"]
    assert [tags(rel, p, split).track_number for p in ["B4", "B5", "B6"]] == ["9", "10", "11"]
    assert tags(rel, "B6", split).track_total == "11"  # 8 before the suite + 3 parts
    folded = tags(rel, "B4", [])
    assert folded.track_number == "9" and folded.track_total == "9" and folded.work is None
    assert folded.title == "Feel The Benefit"


def test_synthetic_classical_parts_span_a_side_change():
    rel = symphony()
    split = ["A1"]
    got = [tags(rel, p, split) for p in ['A1', 'A2', 'B1', 'B2']]
    assert [t.track_number for t in got] == ["1", "2", "3", "4"]
    assert got[2].title == f"{WORK}: III. Scherzo" and got[2].work == WORK
    assert all(t.artist == "Antonín Dvořák" for t in got)
    assert got[0].composers == ("Antonín Dvořák",)


def test_part_tags_in_flac_and_id3():
    t = TagSet(artist="A", album="B", title="W: P", track_number="1", year=1960, label=None,
               release_id=1, work="W")
    flac, id3 = FakeFlacAudio(), FakeId3Audio()
    h = MetadataHandler(discogs_token="", user_agent="")
    h._apply_vorbis(flac, t)
    h._apply_id3(id3, t)
    assert flac.values["WORK"] == "W"
    assert str(id3.tags["TIT1"]) == "W"


def test_first_part_sharing_the_work_position_is_tagged_and_named_as_the_part():
    """The umbrella sits at its first part's position (A1 / B4): once split, that position is
    movement I, not the whole work — for the title, the work tag and the file name."""
    rel, handler = symphony(), MetadataHandler(discogs_token="", user_agent="")
    split = ["A1"]
    first = tags(rel, "A1", split)
    assert first.title == f"{WORK}: I. Adagio - Allegro Molto" and first.work == WORK
    assert handler.create_track_filename(FakeTrack("A1"), rel, "flac", split).startswith("A1-") and \
        "I. Adagio" in handler.create_track_filename(FakeTrack("A1"), rel, "flac", split)
    assert tags(tenCC(), "B4", ["B4"]).title == "Feel The Benefit: Reminisce And Speculation"
    # Folded (only the work's own position exported): still the whole work
    folded = tags(rel, "A1", [])
    assert folded.title == WORK and folded.work is None
    assert handler.create_track_filename(FakeTrack("A1"), rel, "flac", []) == \
        handler.create_track_filename(FakeTrack("A1"), rel, "flac")


def tags_unprefixed(release, position, split):
    return MetadataHandler(discogs_token="", user_agent="")._build_tag_set(
        FakeTrack(position), release, None, SEQ, split, prefix_part_titles=False)


def test_prefix_off_gives_bare_part_title_but_keeps_work_tag():
    rel, split = tenCC(), ["B4"]
    off = tags_unprefixed(rel, "B5", split)
    assert off.title == "A Latin Break" and off.work == "Feel The Benefit"
    assert off.track_number == tags(rel, "B5", split).track_number
    assert off.artist == tags(rel, "B5", split).artist
    # the default is unchanged
    assert tags(rel, "B5", split).title == "Feel The Benefit: A Latin Break"
    # a part already named like the work stays itself
    assert tags_unprefixed(rel, "B6", split).title == "Feel The Benefit"


def test_prefix_off_falls_back_to_work_title_for_an_empty_part_title():
    rel = symphony()
    rel.tracks[0].parts[1]["title"] = ""
    got = tags_unprefixed(rel, "A2", ["A1"])
    assert got.title == WORK and got.work == WORK


def test_prefix_off_changes_filename_and_default_is_unchanged():
    rel, handler, split = tenCC(), MetadataHandler(discogs_token="", user_agent=""), ["B4"]
    prefixed = handler.create_track_filename(FakeTrack("B5"), rel, "flac", split)
    assert prefixed.startswith("B5-Feel The Benefit") and prefixed.endswith("A Latin Break.flac")
    bare = handler.create_track_filename(FakeTrack("B5"), rel, "flac", split, prefix_part_titles=False)
    assert bare == "B5-A Latin Break.flac"


def test_prefix_off_reaches_every_tagger(tmp_path):
    seen = []
    handler = MetadataHandler(discogs_token="", user_agent="")
    handler._build_tag_set = lambda track, release, cover, numbering, split_works, prefix: seen.append(prefix)
    for fmt in ("flac", "mp3", "aiff"):
        handler.tag_file(tmp_path / "x", FakeTrack("B5"), tenCC(), None, fmt, SEQ, ["B4"], prefix_part_titles=False)
    assert seen == [False, False, False]


def test_process_request_prefix_flag_reaches_output_spec():
    from backend import api
    base = dict(file_id="f", release_id=1, track_mapping=[])
    assert api._output_spec(api.ProcessRequest(**base)).prefix_part_titles is True
    assert api._output_spec(api.ProcessRequest(**base, prefix_part_titles=False)).prefix_part_titles is False


def test_pipeline_passes_split_works_and_prefix_choice_to_tagging_and_naming(session, tmp_path):
    """The part titles and numbering depend on which works the user split, so the pipeline hands
    the spec's split works (and its prefix choice) to both file naming and tagging."""
    from backend.sessions import OutputSpec, pipeline
    from tests.test_pipeline import FakeAudio, FakeMetadata, FakeRelease

    class Recording(FakeMetadata):
        def __init__(self, release):
            super().__init__(release)
            self.seen = []

        def tag_file(self, file_path, track, release, cover_data, output_format, track_numbering="vinyl",
                     split_works=None, prefix_part_titles=True):
            self.seen.append(("tag", list(split_works), prefix_part_titles))

        def create_track_filename(self, track, release, output_format, split_works=None,
                                  prefix_part_titles=True):
            self.seen.append(("name", list(split_works), prefix_part_titles))
            return f"{track.vinyl_number}-x.{output_format}"

    metadata = Recording(FakeRelease(id=99))
    spec = OutputSpec(output_format="flac", output_dir=tmp_path / "out", prefix_part_titles=False,
                      split_works=("A1",))
    pipeline.run(session=session, spec=spec, release_id=99, audio_processor=FakeAudio(),
                 metadata_handler=metadata, on_progress=lambda event: None)
    assert metadata.seen and all(entry[1:] == (["A1"], False) for entry in metadata.seen)
    assert {entry[0] for entry in metadata.seen} == {"tag", "name"}


# ---- the client says which works are split: the server never infers it from the exported positions ----

def plain_release(tracklist, genres=(), credits=()):
    return DiscogsRelease(SimpleNamespace(
        id=1, title="T", year=1960, artists=[SimpleNamespace(name="X", data={"name": "X"}, join="", anv="")],
        labels=[], formats=[], images=[], data={"genres": list(genres), "extraartists": list(credits)},
        tracklist=tracklist))


def index_track(parts, title="Suite", position=""):
    return raw(position, title, "", "index", [
        {"position": p, "type_": "track", "title": t, "duration": "3:00"} for p, t in parts])


def suffix_release():
    return plain_release([raw("A1", "One", "3:00"),
                          index_track([("A2a", "I"), ("A2b", "II"), ("A2c", "III")]),
                          raw("B1", "Last", "3:00")])


def test_split_work_numbers_the_other_side_exported_on_its_own():
    """Side A exported with the suite split (A1=1..A2c=4, total 5): side B, exported alone in another
    export, must continue at 5 because the release says the suite is split, not because B's positions do."""
    rel = suffix_release()
    split = ["A2"]   # the umbrella sits at its first part's base position
    side_a = [tags(rel, p, split) for p in ("A1", "A2a", "A2b", "A2c")]
    side_b = tags(rel, "B1", split)
    assert [t.track_number for t in side_a] == ["1", "2", "3", "4"]
    assert side_b.track_number == "5" and side_b.track_total == side_a[0].track_total == "5"
    # not split: the suite is one track on both sides' files
    assert tags(rel, "B1", []).track_number == "3" and tags(rel, "B1", []).track_total == "3"


def test_whole_position_parts_are_the_umbrella_unless_the_work_is_split():
    """Parts at A3 and B1 (the umbrella sits at A3): exporting only A3 is the whole work when it is
    not split, and part I when it is - whatever else the export covers."""
    rel = plain_release([raw("A1", "One", "3:00"), raw("A2", "Two", "3:00"),
                         index_track([("A3", "I"), ("B1", "II")]), raw("B2", "Last", "3:00")])
    whole = tags(rel, "A3", [])
    assert whole.title == "Suite" and whole.work is None
    part = tags(rel, "A3", ["A3"])
    assert part.title == "Suite: I" and part.work == "Suite"
    assert tags(rel, "B1", ["A3"]).title == "Suite: II"
    assert tags(rel, "B2", ["A3"]).track_number == "5"
    handler = MetadataHandler(discogs_token="", user_agent="")
    assert "I.flac" in handler.create_track_filename(FakeTrack("A3"), rel, "flac", ["A3"])
    assert handler.create_track_filename(FakeTrack("A3"), rel, "flac", []).endswith("Suite.flac")


def test_numbering_without_split_works_is_the_releases_own_position_list():
    """Duplicate positions keep upstream's numbering: nothing is sorted or de-duplicated."""
    rel = plain_release([raw("A1", "One"), raw("A1", "One again"), raw("A2", "Two"), raw("B1", "Three")])
    t = tags(rel, "A2", [])
    assert (t.track_number, t.track_total) == ("3", "4")


def test_process_request_validates_split_works():
    import pytest
    from pydantic import ValidationError
    from backend import api
    base = dict(file_id="f", release_id=1, track_mapping=[])
    assert api.ProcessRequest(**base).split_works == []
    assert api._output_spec(api.ProcessRequest(**base, split_works=["A1"])).split_works == ("A1",)
    with pytest.raises(ValidationError):
        api.ProcessRequest(**base, split_works=["A1"] * (api.MAX_SPLIT_WORKS + 1))
    with pytest.raises(ValidationError):
        api.ProcessRequest(**base, split_works=["A" * (api.MAX_SPLIT_WORK_POSITION + 1)])


# ---- credits of a split part ----

def concerto(parts, credits):
    return plain_release([raw("A1", "Overture", "3:00"), index_track(parts, title="Concerto")],
                         genres=("Classical",), credits=credits)


def performers(release, position, split):
    got = tags(release, position, split)
    return got.performers, got.conductors


def test_credit_on_one_movement_reaches_only_that_part():
    for parts in ([("B1a", "I"), ("B1b", "II")], [("B1", "I"), ("B2", "II")]):
        first, second = parts[0][0], parts[1][0]
        rel = concerto(parts, [{"name": "Solo", "role": "Piano", "tracks": second},
                               {"name": "Cond", "role": "Conductor", "tracks": f"{first} to {second}"}])
        assert performers(rel, first, ["B1"]) == ((), ("Cond",))
        assert performers(rel, second, ["B1"]) == ((("Solo", "Piano"),), ("Cond",))
        assert performers(rel, "A1", ["B1"]) == ((), ())


def test_split_part_carries_the_umbrellas_own_track_credits():
    index = index_track([("B1a", "I"), ("B1b", "II")], title="Concerto")
    index.credits = [{"name": "Umbrella Cond", "role": "Conductor"}]
    rel = plain_release([raw("A1", "Overture", "3:00"), index], genres=("Classical",))
    assert performers(rel, "B1a", ["B1"])[1] == ("Umbrella Cond",)
    assert performers(rel, "B1b", ["B1"])[1] == ("Umbrella Cond",)


# ---- only a work whose parts all have lettered vinyl positions can be split ----

def numeric_release():
    """1, 2, index[3a, 3b], 4, 5: the umbrella's numeric position becomes A#/B# but the parts stay raw."""
    return plain_release([raw("1", "One", "3:00"), raw("2", "Two", "3:00"),
                          index_track([("3a", "I"), ("3b", "II")]), raw("4", "Four", "3:00"), raw("5", "Five", "3:00")])


def numeric_whole_parts_release():
    return plain_release([raw("1", "One", "3:00"), index_track([("2", "I"), ("3", "II")]), raw("4", "Four", "3:00")])


def empty_part_release():
    return plain_release([raw("A1", "One", "3:00"), index_track([("A2", "I"), ("", "II"), ("A3", "III")])])


def test_serialize_offers_parts_only_for_a_splittable_work():
    for release in (numeric_release(), numeric_whole_parts_release(), empty_part_release()):
        assert not [t for t in _serialize_release(release)["tracks"] if "parts" in t]
    lettered = plain_release([raw("A1", "One", "3:00"), index_track([("A2", "I"), ("B1a", "II"), ("B1.2", "III")])])
    assert [p["position"] for p in _serialize_release(lettered)["tracks"][1]["parts"]] == ["A2", "B1a", "B1.2"]


def test_a_split_works_entry_for_an_unsplittable_work_is_ignored():
    handler = MetadataHandler(discogs_token="", user_agent="")
    for release in (numeric_release(), numeric_whole_parts_release(), empty_part_release()):
        umbrella = next(t for t in release.tracks if t.parts)
        for track in release.tracks:
            assert tags(release, track.position, [umbrella.position]) == tags(release, track.position, [])
            assert handler.create_track_filename(FakeTrack(track.position), release, "flac", [umbrella.position]) == \
                handler.create_track_filename(FakeTrack(track.position), release, "flac", [])
    numeric = numeric_release()
    assert tags(numeric, "A3", [numeric.tracks[2].position]).title == "Suite"


def test_a_row_at_a_split_umbrellas_own_position_that_is_no_part_is_the_umbrella():
    """B4 (a whole-position umbrella) with parts B4a/B4b: a track exported at "B4" is no part, so
    the split umbrella is not skipped for it and the plain lookup must not return it either."""
    rel = plain_release([raw("A1", "One", "3:00"), index_track([("B4a", "I"), ("B4b", "II")])])
    handler = MetadataHandler(discogs_token="", user_agent="")
    assert handler._find_discogs_track(FakeTrack("B4"), rel, ["B4"]) is None
    assert handler._find_discogs_track(FakeTrack("B4a"), rel, ["B4"]).title == "Suite: I"
    assert handler._find_discogs_track(FakeTrack("B4"), rel, []).title == "Suite"


# ---- what makes a work splittable ----

def test_dot_or_hyphen_letter_sub_indexes_are_lettered_positions():
    for parts in ([("A2.a", "I"), ("A2.b", "II")], [("A1-a", "I"), ("A1-b", "II")], [("A1.i", "I"), ("A1.ii", "II")],
                  [(" A2 ", "I"), ("A3", "II")]):
        release = plain_release([index_track(parts)])
        assert release.tracks[0].splittable, parts
        assert "parts" in _serialize_release(release)["tracks"][0]
    # surrounding blanks do not leak into the part positions the export uses
    assert [p["position"] for p in plain_release([index_track([(" A2 ", "I"), ("A3", "II")])]).tracks[0].parts] == ["A2", "A3"]


def test_a_part_position_with_trailing_text_is_not_lettered():
    release = plain_release([index_track([("A2", "I"), ("A3 (cont.)", "II")])])
    assert not release.tracks[0].splittable


def test_parts_must_be_distinct_and_not_collide_with_another_track():
    assert not plain_release([index_track([("A2", "I"), ("A2", "II")])]).tracks[0].splittable
    colliding = plain_release([index_track([("A1", "I"), ("A2", "II")]), raw("A2", "Plain", "3:00")])
    assert not colliding.tracks[0].splittable
    assert "parts" not in _serialize_release(colliding)["tracks"][0]
    # the umbrella itself shares its first part's position by design
    assert plain_release([index_track([("A1", "I"), ("A2", "II")]), raw("A3", "Plain", "3:00")]).tracks[0].splittable


def test_parts_may_not_collide_with_another_works_parts_or_a_padded_position():
    first = index_track([("A1", "I"), ("A2", "II")], title="One")
    second = index_track([("B1", "I"), ("A2", "II")], title="Two")
    both = plain_release([first, second])
    assert not both.tracks[0].splittable and not both.tracks[1].splittable
    # a top-level position with stray blanks still collides with the part it equals
    padded = plain_release([index_track([("A1", "I"), ("A2", "II")]), raw("A2 ", "Plain", "3:00")])
    assert not padded.tracks[0].splittable
