# laika

My personal AI assistant.

I built the first Laika in 2019, before the generative AI explosion. All of
its understanding came from node-nlp, a simple text classifier: each skill
listed a few example sentences, and every message went to the closest match.

It was frustrating. Any phrasing I hadn't thought of went to the wrong skill,
and every reply was a string I had typed in advance. It felt more like filling
out a form than talking to an assistant.

Today, that frustration is gone. Laika still starts the same way: a tiny model
on my own machine (MiniLM) matches each message with a plugin's examples. When
it isn't sure, Jev, a decision model, picks the plugin. Then an LLM writes the
reply in its own words, so any phrasing works and nothing is typed in advance.

The plugins grew up too. They connect Laika to my other projects, my data and
the AI agents I work with. It runs on several of my machines at once, and I
talk to it from the browser, my iPhone, my Mac and my watch.

## license

[MIT](./LICENSE). Fork it, swap the plugins for your own and make it yours.
If you build something cool with it, [I'd love to hear about it](https://www.linkedin.com/in/felipelimadasilva)!
