# Deploy GXBrain in static mode

Static mode serves the contents of `frontend/dist/` over HTTPS. Gemini handles chat and microphone transcription, Google Cloud handles speech playback, and the browser stores the encrypted vault in IndexedDB. FanshaweOnline is optional.

## 1. Get the API keys

1. **Gemini** — Sign in to [Google AI Studio](https://aistudio.google.com/apikey), choose **Create API key**, and select a Free Tier project. GXBrain defaults to `gemini-3.5-flash-lite`. Leave the project on the Free Tier to use its free quota. Model access and limits vary by project. [Gemini API pricing](https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite)
2. **Chirp 3: HD** — In your existing billing-enabled GCP project, enable the [Cloud Text-to-Speech API](https://console.cloud.google.com/apis/library/texttospeech.googleapis.com). In **APIs & Services → Credentials**, create an API key, choose **Restrict key**, and select **Cloud Text-to-Speech API**. Under **Application restrictions → Websites**, allow the deployed HTTPS origin. For GitHub Pages, use the `https://OWNER.github.io` origin because the browser may send only the origin as a referrer. If you use several hosts, include each one. Chirp 3: HD includes 1 million free characters per month. Usage above that allowance is billed. [Cloud TTS pricing](https://cloud.google.com/text-to-speech/pricing) · [API key restrictions](https://docs.cloud.google.com/docs/authentication/api-keys)

Enter both keys in **Memory → Status** after opening your vault. Use **Test** beside each key, then **Save keys**. The static files contain no credentials. While unlocked, GXBrain sends the relevant request data directly to the configured service over HTTPS.

## 2. Build and host

From the repository root:

```sh
cd frontend
npm ci
VITE_BACKEND_MODE=0 npm run build
```

By default the build uses relative asset URLs. For a fixed project path, build with `VITE_BACKEND_MODE=0 VITE_BASE_PATH=/GXBrain/ npm run build`. Keep the trailing slash in the deployment URL.

- **Cloudflare Pages** — On the Free plan, use **Workers & Pages → Create → Pages → Direct Upload** and upload the `frontend/dist` folder. Open your `https://PROJECT.pages.dev/` URL. [Cloudflare Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)
- **GitHub Pages** — In a public repository, set **Settings → Pages → Source** to **GitHub Actions**. In your Pages workflow, check out the repository, run the build commands above with `VITE_BASE_PATH=/GXBrain/` (or your actual repository path), upload `frontend/dist` with `actions/upload-pages-artifact`, and publish with `actions/deploy-pages`. Grant the deploy job `pages: write` and `id-token: write`. Open `https://OWNER.github.io/GXBrain/`. [GitHub Pages workflow](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)
- **Existing GCP VM** — Copy the **contents** of `frontend/dist/` to `/srv/gxbrain` on the VM. Make the files readable by Caddy. On the existing FOL HTTPS host, use the site block below, retaining any other site blocks in your Caddyfile. This serves GXBrain at `https://fol.example.com/GXBrain/` without adding a separate host or app server. Paste `https://fol.example.com/gxbrain-fol` and the FOL pairing token into Status.

```caddyfile
fol.example.com {
	encode zstd gzip
	redir /GXBrain /GXBrain/ 308

	handle_path /GXBrain/* {
		root * /srv/gxbrain
		@fresh path / /index.html /version.json /sw.js /manifest.webmanifest
		header @fresh Cache-Control "no-cache"
		file_server
	}

	handle_path /gxbrain-fol/* {
		@bootstrap {
			method GET
			path /api/bootstrap
		}
		@topic {
			method POST
			path /api/topics/content
		}
		header Cache-Control "no-store"
		route {
			reverse_proxy @bootstrap 127.0.0.1:47832
			reverse_proxy @topic 127.0.0.1:47832
			respond 404
		}
	}

	handle {
		reverse_proxy 127.0.0.1:47832 {
			flush_interval -1
		}
	}
}
```

On the VM, run `sudo caddy validate --config /etc/caddy/Caddyfile`, then `sudo systemctl reload caddy`. Replace `fol.example.com` with the existing FOL hostname. The alias keeps GXBrain and its direct FOL reads on the same origin and leaves FOL’s own app routes in place.

### Optional cross-origin FOL

For Pages or another separate origin, use an HTTPS FOL companion that accepts a bearer pairing token. The companion or proxy must answer `OPTIONS` preflights for the exact GXBrain origin and allow `GET, POST, OPTIONS` and the `Authorization, Content-Type` request headers. Return the same allowed origin on the actual responses and include `Vary: Origin`. The stock companion also checks the origin of POST requests, so CORS headers alone will still leave topic reading blocked. Use the same-origin Caddy setup above, or configure the companion to admit the trusted GXBrain origin specifically for the bearer-authenticated, read-only topic-content route. See the two routed endpoints in the snippet. Leave the FOL fields blank to use GXBrain without School data.

## 3. Open the vault and move it between devices

1. Open the deployed URL and create a vault passphrase with at least 12 characters. Keep the passphrase somewhere safe. Open **Memory → Status**, test and save your connections, then choose your model and voice under **Memory → Voice**.
2. In the [thin iOS shell](../ios/README.md), enter the same deployed HTTPS URL, including `/GXBrain/` when applicable. Keep **Protect saved passphrase** enabled and select **Remember with Face ID** while setting up or unlocking the vault. On later launches, the shell can retrieve the passphrase from Keychain with Face ID or the device passcode. Use the shell for phone-native Bluetooth lights.
3. On the source device, open **Memory → Status → Encrypted Vault Backup → Export .json**. On iPhone in the current shell build, choose **Save to Files** or use AirDrop in the share sheet. Transfer the encrypted file to the other device.
4. On the destination, dismiss the setup dialog if it opens, then open **Memory → Status → Import .json**. Select the file and confirm **Replace vault**. Unlock using the **source vault’s** passphrase and enable Face ID again on the destination if desired. Import replaces the existing vault on that device, so export its backup first if you want to keep it.
