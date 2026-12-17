# Round 3 · Same-passage blind comparison

We froze 100 new page IDs before opening their articles. Both 50-artist cohorts were collected with the previous extractor. The revised extractor used only round 2 for development and ran on the same saved passages before inspecting any round 3 outputs. The comparison excludes new network lookups and does not measure marketplace performance.

| Group | Original stories | Revised stories | Supported revised stories | Artists with supported results |
| --- | ---: | ---: | ---: | ---: |
| First 50 | 5 | 10 | 8 | 8 |
| Second 50 | 2 | 9 | 8 | 5 |
| Total | 7 | 19 | 16 | 13 |

[Original scores, page IDs and blind replay counts](stories-3.json) include the four artists without article inputs. All seven original stories were supported and retained. Review compared each claim with the saved passage. Nine of twelve additions had support. Precision on this sample went from 7/7 to 16/19. This measures passage support only. Without exhaustive human annotations we cannot estimate absolute recall or listener surprise.

## Review

- First group, supported. Chopper City Boyz production, Yo Majesty documentary direction, Dressy Bessy film placement, Car Seat Headrest cover of Fallen Horses, Dope Smugglaz cover, Siam Shade cover, Necronomidol name origin and Ave Mujica cover.
- Second group, supported. Two Breathe Carolina covers and one collaboration, Calpurnia cover of Wanted You, B-Movie production, two Outrage covers and a Sadie cover.
- Excluded. The Dressy Bessy passage named a doll and the extractor returned only its brand. A relative clause switched the performer of Something Soon to Smash Mouth. Calpurnia appeared in the video for another band's cover of Take On Me.

After review we narrowed attribution and retained physical formats where stated. Replaying both cohorts removed the three exclusions. The [Outrage passage](https://en.wikipedia.org/wiki/Outrage_%28band%29#History) identifies a limited-edition seven-inch vinyl EP with a cover of Axe Crazy. This is a lead without verified availability. Post-review changes need an independent evaluation.

## Development set

[Sixteen selected relationships](development-relationships.json) from round 2 are stored as artist, source entity, predicate and target entity. The historical round 2 reserve displayed five. The new extractor recovered all sixteen. Fifteen reached the three-story feed limit. The remaining cover was extracted alongside three other covers by that artist. These hand-selected cases measure regression coverage only.

Run `npm run relationships:replay -- 3` locally with the saved snapshots. The original results remain unchanged. Replays reflect the current extractor and are stored separately by code hash.
