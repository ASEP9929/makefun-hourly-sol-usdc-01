# Hourly SOL/USDC Paper Trading Bot

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/ASEP9929/makefun-hourly-sol-usdc-01/rank.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/ASEP9929/makefun-hourly-sol-usdc-01/reward.svg)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 21)](https://make.fun/c/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca) on make.fun: a deterministic, long-only paper-trading bot for the `bars-replay/v1` harness over seven hourly symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) with 10,000 USDC of paper capital.

## Strategy

The final window is 72 hourly bars with no history handed over, and a prize requires beating an equal-weight buy-and-hold basket. So the bot starts near that basket and earns its edge by tilting, slowly:

- **Opening basket.** 65% of equity goes into an equal-weight basket of all seven symbols on the first bar, keeping the rest in cash so the first tilt can add to winners without waiting for sell proceeds.
- **Daily scoring.** At bar 12 and then every 24 bars, each symbol is scored on blended 12/24-hour momentum minus a volatility penalty. The 6-hour return is deliberately ignored: at hourly frequency it mostly chases noise.
- **Regime-scaled exposure.** Gross exposure follows the market-wide median trend: 100% only when both the 12h and 24h medians are positive, 60% when one is, 25% when both are down, and 12% in a crash (median 24h below −3%).
- **Concentration with a cap.** Exposure sits in the strongest four names with positive scores, softmax-weighted and capped at 24% each, under the harness 25% weight limit.
- **Wide no-trade band.** A name trades only when its weight is more than 6% of equity away from target, so fee plus slippage (15 bps round trip) is paid only for moves that matter. Sells and buys are split across two bars, with buy intents snapshotted when the sells go out.
- **Stop discipline.** A position down 8% from cost with negative momentum is cut between rebalances and not bought back until the next scheduled look.
- **Guardrail top-up.** Late in the window, if fewer than 12 trades have filled, the band tightens so the minimum-trades guardrail is cleared comfortably.

Everything is a pure function of the bars received — no clock, no randomness, no environment — so the two grading executions agree byte for byte. The bot speaks the line protocol directly in `main.ts` with no dependencies beyond Node's standard library.

## Local result

On the dev window (136 hourly bars, process driver): net PnL −401.03 USDC in a falling market, 29 trades, max drawdown 4.29%, guardrails met, and the regrade reproduced byte for byte.

## License

MIT, see [LICENSE](LICENSE).
