[![Ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/tsurdan)

# Just News

**Just News** is a Chrome extension that automatically replaces misleading or clickbait news headlines with clear, factual, and objective alternatives. It enhances your browsing experience by letting you know the essence of an article—without needing to click.

---
![KP1mFZOFQaGl_1280_800](https://github.com/user-attachments/assets/ae2a1c74-91b9-4a77-981f-262870f9729a)


## 🧠 How It Works

- Scans the page for visible news headlines.
- Extracts the full article content for each headline.
- Uses **Google Gemini** (free API key, no credit card needed) to generate a new, informative title. Groq, OpenAI, and Claude are also supported if you prefer another provider.
- Replaces the original headline directly on the page, in real time.

---

## 🔑 Setup Instructions

1. Download the extention from [chrome web store](https://chromewebstore.google.com/detail/just-news/bjeicinigicmeicfnibabdfanajpigln)
2. Enter to your favorite news website
3. Click on the Just-News extention icon
4. Follow the guide in the extension popup to generate and add your **free Google Gemini API key**.
5. Done. No more clickbait headlines.

---

## 📋 Features

### Free Version
- Clean, informative, non-clickbait headlines
- Multi-language support  
- Works on X and Facebook: adds a box with a clear headline and a short summary above every post, including the news article it links to
- Lightweight and fast
- Daily usage limit

### Premium Version
- Unlimited daily usage
- Multiple rewriting modes (Cynic, Optimist, Conspirator)
- Custom prompt modes
- Summarization on hover
- Auto mode: headlines are replaced by themselves as you scroll

---

## 🔐 Privacy Policy

Just News is designed with privacy in mind:

- No tracking of the sites you visit or what you read
- Anonymous usage statistics are off unless you choose to share them
- No ads
- No personal data collection
- Article content is sent only to selected LLM API for headline rewriting
- Your API key, premium status and settings are saved in **your browser's sync storage**, so they are shared between your own devices when browser sync is on. We never receive them
- Usage counters for free tier limits and cached headlines are kept on your device only

For more details check the `privacy policy.md` file

---

## 💻 Dev Setup Instructions

1. Clone this repository.
2. Load it as an unpacked extension in Chrome:
   - Go to `chrome://extensions/`
   - Enable **Developer mode**
   - Click **"Load unpacked"** and select the project folder
3. Follow the guide in the extension popup to generate and add your **free Google Gemini API key**.

---
## 🤝 Contributing

Want to improve or extend the extension? Contributions are welcome!
You can find bugs or feature suggestions in the repo issues.
Missing a website? [Request it here](https://github.com/tsurdan/Just-News/issues/new?template=request_new_website.md), or from the extension's options page.

1. Fork this repository
2. Create a new branch: `git checkout -b feature/my-feature`
3. Commit your changes: `git commit -m "Add my feature"`
4. Push to your fork: `git push origin feature/my-feature`
5. Open a Pull Request

Please open issues for bugs or feature suggestions. Let's make the news readable again—together!

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).

Demo image credit to [hotpot.ai](https://hotpot.ai/templates/chrome-promotional-marquee)
