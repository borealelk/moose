# Blind story extraction · Round 1

The sampling frame covered five English Wikipedia categories for American indie rock, English electronic music, American hip-hop, Canadian rock and Japanese heavy metal groups. We excluded the 190 catalog subjects using normalized names and known article titles. We froze two groups of ten artists per category before reading article content. [Results and page IDs](stories-1.json) keep these artists out of future blind rounds.

| Metric | Baseline | Fresh evaluation after changes |
| --- | ---: | ---: |
| Artists attempted | 50 | 50 |
| Nonempty article input | 49 | 47 |
| Artists with sections beyond the introduction | 6 | 33 |
| Titles failing the identity rule | 4 | 0 |
| Artists with extracted stories | 0 | 0 |
| Matched editions, direct offers or searches | 0 | 0 |

After the baseline we expanded section selection, accepted qualified music group names and added soundtrack and naming patterns. A replay of the original passages produced two soundtrack candidates. These are development results. One concerned a [later rescore of Drive](https://www.nme.com/news/music/bastille-21-1233144), so the story alone cannot identify a specific soundtrack edition.

The second group was opened after freezing the revised rules. Manual review after scoring identified missed relationships, including [a band name from a game](https://en.wikipedia.org/wiki/Hadouken!_\(band\)), [a recording sampled by another artist](https://en.wikipedia.org/wiki/Mantronix#History), [a song on a soundtrack](https://en.wikipedia.org/wiki/Monsters_of_Folk) and [a sleeve illustrator](https://en.wikipedia.org/wiki/Merry_\(band\)#History). These examples are now development data.

The two groups differ. Section coverage alone cannot establish a causal improvement. With no extracted stories, relevance, novelty and product accuracy are unmeasured. No book resolver was exercised. The benchmark starts from known pages and omits artist search, discographies, member lookup and ordinary merchandise.
