# Changelog

## [0.1.9](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.8...pi-recurse-v0.1.9) (2026-12-29)


### Features

* add paced quota/billing circuit breaker and fallback routing ([8c19eab](https://github.com/trvon/pi-recurse/commit/8c19eabbe10db7e64b106982a292706947629646))
* add paced quota/billing circuit breaker and fallback routing ([4cc4efb](https://github.com/trvon/pi-recurse/commit/4cc4efbf12bc286177e07478d281744ce026dfd8))


### Bug Fixes

* avoid polynomial backtracking in retry-after regex ([45f5d5d](https://github.com/trvon/pi-recurse/commit/45f5d5d7f79d0ead9ff52d792cbd4cdaffd4b675))

## [0.1.8](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.7...pi-recurse-v0.1.8) (2026-12-21)


### Features

* add adaptive prompt pacing ([4ee5748](https://github.com/trvon/pi-recurse/commit/4ee57483b22b2201769b5f9fa71938ec7cc8af2c))
* show background RLM job and advisor status in TUI status bar ([024a1a0](https://github.com/trvon/pi-recurse/commit/024a1a085ab634a5ff6d5ce6bb968e8a66aff5e6))
* show background RLM job and advisor status in TUI status bar ([0820e9b](https://github.com/trvon/pi-recurse/commit/0820e9bfd1ab5748ef4d1dab0b3ad4aca1d26e12))


### Bug Fixes

* avoid ambiguous status regex ([b622064](https://github.com/trvon/pi-recurse/commit/b62206445d0dccd2dbe1f32210447c98b1ec059c))
* parse wrapped status codes safely ([20a28d1](https://github.com/trvon/pi-recurse/commit/20a28d1c229be66b17088501de6cb4647c0012b5))

## [0.1.7](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.6...pi-recurse-v0.1.7) (2026-12-16)


### Features

* implement SUBAGENTS_RPC v2 provider for pi-loop orchestration ([44c0456](https://github.com/trvon/pi-recurse/commit/44c0456f4cf76e976792d36e0c19e0ca0af2f5f9))
* implement SUBAGENTS_RPC v2 provider for pi-loop orchestration ([ade12a9](https://github.com/trvon/pi-recurse/commit/ade12a92adfb05749ff5cbd9d1ad578ab28de374))
* integrate with pi-loop harness wakes, job events, and session switches ([7439e75](https://github.com/trvon/pi-recurse/commit/7439e75dd807e60524f10e4e4ff70c07dc7884ef))
* integrate with pi-loop harness wakes, job events, and session switches ([3b35544](https://github.com/trvon/pi-recurse/commit/3b355445d732ad98d9dbd544305420d87339f63a))

## [0.1.6](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.5...pi-recurse-v0.1.6) (2026-12-15)


### Bug Fixes

* uncap maxCalls and advisor revision retries, tighten revise prompts ([2b792a9](https://github.com/trvon/pi-recurse/commit/2b792a98d121bec9ea400b995c850b5f9bc9c971))
* uncap maxCalls and advisor revision retries, tighten revise prompts ([16be9a6](https://github.com/trvon/pi-recurse/commit/16be9a6335decea2582b5c59a21bd1d3fbd31a41))
* uncap maxCalls and advisor revision retries, tighten revise prompts ([20cf628](https://github.com/trvon/pi-recurse/commit/20cf628bb0b7b31e17d96caf8af4d8cc1482daa9))

## [0.1.5](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.4...pi-recurse-v0.1.5) (2026-12-15)


### Bug Fixes

* remove default advisorMaxCalls cap ([e361f7b](https://github.com/trvon/pi-recurse/commit/e361f7bb675ec7c41d8fac740ff1ec1c49a3e9a2))
* reserve cumulative maxBytes before parallel chunk reads ([d660ba0](https://github.com/trvon/pi-recurse/commit/d660ba0cd840346ac0eac2c1b1d0dd138577d213))


### Performance Improvements

* optimize handle loading and search, clean up advisor and limiter ([29e1d38](https://github.com/trvon/pi-recurse/commit/29e1d3866e9b90a4e685bd88c4a7db4169104760))

## [0.1.4](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.3...pi-recurse-v0.1.4) (2026-12-14)


### Bug Fixes

* hide review reminder and instruct re-review on revise ([45e8474](https://github.com/trvon/pi-recurse/commit/45e8474d52463fc107d294f82d5307df490858cf))
* hide review reminder and instruct re-review on revise ([5c22344](https://github.com/trvon/pi-recurse/commit/5c223449454da41b7e1e2fd3387a80891131c55f))

## [0.1.3](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.2...pi-recurse-v0.1.3) (2026-12-12)


### Features

* ask the advisor for its verdict last, and accept labelled evidence ([bddcd82](https://github.com/trvon/pi-recurse/commit/bddcd82dfca92dbefcc84e9a1767c383a18dbece))
* have a stronger model review work before the agent finishes ([a29f46e](https://github.com/trvon/pi-recurse/commit/a29f46eec0c7c5f62460b29dce288952c66fae5e))
* have a stronger model review work before the agent finishes ([6236f0d](https://github.com/trvon/pi-recurse/commit/6236f0d5470bfbde2560c8f7796fd9a428f5e36a))


### Bug Fixes

* apply default and user excludes when loading directories and globs ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* apply excludes to files named directly and outside the working directory ([f8a1ac8](https://github.com/trvon/pi-recurse/commit/f8a1ac803835ea0d170bdc5fb50f92b2f051f04e))
* ask for a review only while rlm_advise is switched on in direct exposure ([151d106](https://github.com/trvon/pi-recurse/commit/151d1069c00e30d810ae68a7ad357716ab4e309c))
* give child sessions the model providers registered by the parent's extensions ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* read lines and chars within the file when file is given, and keep match context inside it ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* reject partial text from a failed or cut-off child reply ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* remind about uncollected background jobs once per prompt instead of forever ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* report patterns that match no file, and reject timeouts setTimeout cannot hold ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* stop the endless job reminder and repair excludes and child sessions ([533077e](https://github.com/trvon/pi-recurse/commit/533077e7cefe7f3fcb8322bd6499684e4d0112d5))
* treat an advisor reply with conflicting verdicts as unclear ([5dae432](https://github.com/trvon/pi-recurse/commit/5dae4328b07dca87695e33db98f1bb5a7c81afe2))

## [0.1.2](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.1...pi-recurse-v0.1.2) (2026-11-14)


### Features

* give worker calls a grounded-answer system prompt by default ([13f566a](https://github.com/trvon/pi-recurse/commit/13f566a189f643fdee494e77c1973a33ce17dd7e))
* prefer a locally served session model for workers and children ([5412cf6](https://github.com/trvon/pi-recurse/commit/5412cf6f963feb52f30354b4f006e1a4bf2a2900))
* run worker calls and sub-agents in the background ([827be44](https://github.com/trvon/pi-recurse/commit/827be449402b3c1e5ac3893f9f03109c90eacbc7))
* steer models to fire and collect when the worker is slow ([9cfeb0f](https://github.com/trvon/pi-recurse/commit/9cfeb0f558004082f8a3f69ff3d88c857ecceab8))

## [0.1.1](https://github.com/trvon/pi-recurse/compare/pi-recurse-v0.1.0...pi-recurse-v0.1.1) (2026-11-01)


### Features

* bound worker generation and expose completion status ([af06053](https://github.com/trvon/pi-recurse/commit/af0605397844ad36059ec548bb86510b645e9c75))


### Bug Fixes

* isolate recursive handles and bound child sessions ([4d68ddf](https://github.com/trvon/pi-recurse/commit/4d68ddfb9b5052a7d8c25db8eb7dfea8cc24faef))
* override vulnerable minimatch dependency ([678c3d4](https://github.com/trvon/pi-recurse/commit/678c3d44899f144a753b8ea8b1aecf70230a37c6))
* validate tool contracts and favor targeted queries ([dd40edc](https://github.com/trvon/pi-recurse/commit/dd40edc43998378eb0efe4723f81ef1f31e2d80b))

## 0.1.0 (2026-10-29)


### Features

* add codemode RLM tools for large inputs ([83510d1](https://github.com/trvon/pi-recurse/commit/83510d147e1caafddb5e2ddef033e95e43b4147d))
* add recursive rlm_query sub-agents and rlm_handles ([35a3cac](https://github.com/trvon/pi-recurse/commit/35a3cac3ab1877aac1d0b588ebb808c2dbc6df5f))
* configure with pi-recurse.json files instead of environment variables ([b25278f](https://github.com/trvon/pi-recurse/commit/b25278fa746f3ab6a381bada1425256020be2083))
* improve RLM guidance, performance, and reliability ([caa9f67](https://github.com/trvon/pi-recurse/commit/caa9f670a673f989f06a6ae7227955d84ce0e6a2))

## Changelog
