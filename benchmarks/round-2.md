# Blind story extraction · Round 2

The sample was frozen before developing the new extractor. The 100 Wikipedia page IDs are disjoint from round 1. The first 50 were scored before tuning and then used to diagnose errors. The second 50 were first opened after changing the argument selection rules. [Frozen scores and page IDs](stories-2.json) preserve the runs before any manual corrections.

| Measure | Development group at first run | Blind evaluation |
| --- | ---: | ---: |
| Attempted artists | 50 | 50 |
| Nonempty article inputs | 49 | 48 |
| Artists with selected prose | 46 | 42 |
| Selected paragraphs | 176 | 184 |
| Raw relationships | 12 | 6 |
| Stories after deduplication and limits | 11 | 6 |
| Artists with a story | 7 | 5 |
| Book or comic candidates | 0 | 0 |
| Verified offers or searches | 0 | 0 |

## Passage review of all six blind results

| Artist | Relationship | Review |
| --- | --- | --- |
| [Stateless](https://en.wikipedia.org/wiki/Stateless_%28band%29) | Exit and Driv3r | Supported. The game used the demo version. |
| [Stateless](https://en.wikipedia.org/wiki/Stateless_%28band%29) | Bloodstream and Colpo d’occhio | Supported. |
| [The Orion Experience](https://en.wikipedia.org/wiki/The_Orion_Experience#History) | Heartbreaker produced by Maroon 5 | Incorrect. The producer was Jon Kaplan. The linked band qualified the producer. |
| [Pop Etc](https://en.wikipedia.org/wiki/Pop_Etc#In_popular_culture) | Speak Up and Breaking Dawn Part 2 | Supported by the article. The paragraph lacked an inline citation. |
| [9mm Parabellum Bullet](https://en.wikipedia.org/wiki/9mm_Parabellum_Bullet) | Cover of Instant Music | Supported. Appears on the tribute album Rock and Sympathy. |
| [Asterism](https://en.wikipedia.org/wiki/Asterism_%28band%29#History) | Collaboration with Acky Bright | Supported. The album is Planet of Metal. |

Five of the six relationships had passage support, spanning four of 50 artists. This measures support in the saved source. It does not estimate recall, independent factual accuracy, listener surprise or conversion. The benchmark supplies article titles and omits artist search, members and discography. English Wikipedia coverage and the five selected categories limit generalization.

## After scoring

The revised rules suppress the ambiguous producer credit and retain version and album details. Replaying the saved evaluation passages produced five stories. This replay is development evidence. A new blind round is required to evaluate those changes independently.

After adding bibliography URL resolution, a fresh fetch of Asterism surfaced [a JROCK NEWS interview](https://jrocknews.com/2024/06/interview-asterism-planet-of-metal.html). Manual review confirmed the collaboration and revealed a 28-page music book. The engine did not identify a product or check its availability. No artist-specific rule or product link was added.
