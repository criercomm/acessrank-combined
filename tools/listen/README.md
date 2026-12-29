# Listen: a real screen reader on a store

Runs NVDA (Windows) or VoiceOver (Mac) through a store and writes down every phrase it says, using [Guidepup](https://www.guidepup.dev/). It Tabs through the home page, jumps by heading and adds one in-stock product to the cart. It never goes to checkout.

It saves the words, not a sound recording. It is not human testing and not a conformance (VPAT) test: a person confirms each point by ear before it goes to a client.

Check **What was tested** before interpreting the findings. Native video and audio controls can share one focus target. The walk allows up to 16 consecutive stops on that target, 120 Tab presses and 48 heading attempts. The report explains where navigation ended. A repeated target can mean a normal wrap or a trap. Zero flags only describes the steps recorded.

## Run it on GitHub (nothing to install)

Actions tab > **Listen to a store** > **Run workflow**. Type the store address and choose NVDA, VoiceOver or both. When it finishes, download the report at the bottom of the run's page. Only run it on stores we have permission to test.

It starts only when someone presses the button. The live server can't run it: NVDA needs Windows and VoiceOver needs a Mac.

## Practice run

`npm ci && npx playwright install chromium && npm run practice -- https://store.com` uses Guidepup's stand-in, which predicts speech from the page's code. It is for checking this tool. Don't share its report with a client.

## What it flags

| Code | Meaning |
| --- | --- |
| L1 | Nothing was said when the shopper landed on something |
| L2 | No name was said, only "link" or "button" |
| L3 | A file name or web address was read out |
| L4 | Links that sound the same go to different pages |
| L5 | No headings were heard |
| L6 | Nothing was heard after Add to cart, and the page did nothing for the shopper |
| L7 | The page posted a message or moved the shopper after Add to cart, but it wasn't heard in time. Listen by hand |
| L8 | The reader spoke without a recognizable cart update. Review the transcript by ear |

For a real cart test, Listen activates the button once and listens for 12 seconds. NVDA records speech during the action. VoiceOver samples the caption repeatedly, so very brief changes can still be missed. L8 uses English keywords as a review hint. Neither the presence nor the absence of a flag establishes that the cart changed. The practice reader is a stand-in. Stores that block automated visits stop the run.
