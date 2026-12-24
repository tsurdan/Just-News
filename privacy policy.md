# Extension Privacy Policy

## Data Collection
Just News Chrome Extension does not collect your name, your email, your API key, the pages you visit or the headlines you read. Your data is never sold or used for advertising. If you agree to it, the extension shares the anonymous usage statistics described below.

## Usage Statistics
This is off by default. You can turn it on or off at any time in the extension's options page, and turning it off also deletes totals that were not sent yet.

If it is on, the extension sends one message for each day of use, with only these totals:
- How many times you clicked the icon
- How many headlines were rewritten, and how many were shown from the cache
- How many errors and rate limits there were
- The selected mode and AI provider, free or premium plan, and whether automatic replacement is on
- The extension's version

It never includes websites, headlines, posts, prompts, API keys, or an ID of you or your device.

The statistics are processed by [Aptabase](https://aptabase.com/legal/privacy), a privacy-focused analytics service, and stored in the United States for up to 5 years. As with any internet request, Aptabase receives your IP address and browser details. It uses them to find your country and region, and to count users with a code that changes every day, and says it never stores the IP address itself. The statistics are used only to improve the extension, in line with the Chrome Web Store User Data Policy, including its Limited Use requirements.

## Freemium Model
The extension operates on a freemium model with both free and premium tiers. Usage data such as daily API call counts are tracked locally in your browser to enforce daily limits for free users. These daily limit counters are not transmitted to external servers and remain on your device only.

## Chrome Storage API
The extension uses Google Chrome's Storage API, and uses the stored data only for extension functionality. It is not accessible to other websites, and we never receive it.

Saved in Chrome's sync storage:
- Your API key (for accessing the selected LLM API, defaultly Google Gemini API)
- Premium subscription status (for users who have upgraded)
- User preferences and settings

If browser sync is turned on, your browser provider (for example Google) syncs this data through its servers to the other devices signed in to your account. If sync is off, it stays on your device. Your API key is also sent to the LLM API you selected, to authenticate your requests.

Saved only on your device:
- Daily usage counters (for free tier usage limits)
- Recently rewritten headlines and summaries (a temporary cache)
- Counters for in-page reminders
- Today's usage totals (only if you agreed to share usage statistics)

## Third-Party API
As mentioned, the extension interacts with a third-party API to generate informative headlines. The default LLM API is Google Gemini, but if selected it can instead make requests to Groq, OpenAI (ChatGPT), or Claude. When you click on the extension, it identifies headlines on a news website, extracts the content of the articles, and sends this content to the selected LLM API to generate new headlines. The data sent to the API includes:
- The original headline
- The content of the article. If you are logged in to the news site, this can include text that only subscribers can see
- On X and Facebook: the text of the posts on your screen and right below it, any post they quote, and the news articles they link to, so they can be summarized. This happens when you click the extension icon, and also while you scroll if you turned on automatic replacement. It can include posts that were shared only with you or with a group. Names of the authors are not added, and private messages are never read

No personal information is sent to the API. However, the request headers may include your IP address and user agent string, which are standard for HTTP requests, and this is not something that extensions have control over. If this is a concern, consider using a VPN to mask your IP address.

If you use a provider's free tier (including Google Gemini's free tier), that provider's own terms may allow it to log and review your prompts and generated output to improve its products. Refer to your chosen provider's own privacy policy and terms of service for details, and avoid submitting sensitive or confidential content.

The extension works with your own API key. Requests go directly from your browser to the provider you selected, under your own account and your agreement with that provider, and do not pass through any server of ours. You are responsible for checking that the provider's terms allow your use, including its age, country and usage limits. We are not affiliated with or endorsed by any of these providers.

If you use Google Gemini, please read the [Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms) before creating a key. Among other things, they require you to be at least 18 years old, and say that apps offered to users in the European Economic Area, Switzerland or the United Kingdom may use only Google's paid services. If you are in one of these places, use a key from a project with active billing, or choose another provider in the extension's options page.

## Premium Features and Payment
For premium subscribers, the extension removes daily usage limits and unlocks additional features. Payment processing is handled by external payment providers, and the extension does not store or process payment information directly.

## Permissions
The extension requests the following permissions:
- `activeTab`: To interact with the currently active tab and access its content.
- `scripting`: To inject scripts into web pages.
- `storage`: To store the API key, premium status, usage counters, and settings, as described above.

These permissions are necessary for the extension to function correctly and provide the intended features.

## Changes to the Privacy Policy
If there are substantive changes made to this privacy policy, a new version of the extension will be released, and you will be asked to agree to the amended privacy policy.

## Feedback
If you have questions or concerns about this privacy policy, feel free to create an issue in the repository.