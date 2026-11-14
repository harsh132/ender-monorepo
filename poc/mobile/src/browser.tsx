import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import WebView from 'react-native-webview';

// react-native-webview 14 declares `WebView<P = undefined>`, whose props are then `never`: `object` gives the props as 13.x typed them.
import { hostOf, hostRisk, isNavigable, pageAnswer, providerScriptFor, resolveInput, siteKey, type BrowserService, type SiteRequestsService } from '@ender/sdk';
import { useStore } from '@ender/react';

/** One WebView mount: one site, with its own provider script and token. */
type Page = { url: string; site: string; script: string; token: string };

/**
 * The test host's dapp browser: a WebView with the SDK's provider (`providerScript`, main frame only,
 * before the content), each page message answered by `pageAnswer` with the URL that the WebView
 * reports, https only, and each loaded page in the history. The questions show in the site requests'
 * rows above.
 *
 * One WebView for each site: a top-level page of another site gets a new WebView, with a new script
 * and token (a page that learned its own token must not use it under the next site's name), and an
 * answer goes only to the WebView and the site that asked.
 */
export function DappBrowser({ requests, browser }: { requests: SiteRequestsService; browser: BrowserService }) {
  const view = useRef<WebView<object>>(null);
  const [text, setText] = useState('');
  const [page, setPage] = useState<Page | null>(null);
  /** The page of the mounted WebView, for answers that come after a change of site. */
  const live = useRef<Page | null>(null);
  const [current, setCurrent] = useState('');
  const history = useStore(browser);

  const open = async (url: string) => {
    const site = siteKey(url);
    if (!site || !isNavigable(url)) return;
    const { script, token } = await providerScriptFor(requests, url);
    const next = { url, site, script, token };
    live.current = next;
    setCurrent(url);
    setPage(next);
  };
  const go = () => {
    const to = resolveInput(text);
    if (to) void open(to.url);
  };
  const risk = current ? hostRisk(current) : null;

  return (
    <View style={styles.box}>
      <TextInput
        testID="browser-input"
        style={styles.input}
        value={text}
        onChangeText={setText}
        placeholder="Site or search"
        placeholderTextColor="#5b6b66"
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
      />
      <Pressable testID="browser-go" style={styles.button} onPress={go}>
        <Text style={styles.buttonText}>Open</Text>
      </Pressable>
      <Text testID="browser-host" style={styles.line}>
        {current ? `Site: ${hostOf(current)}${risk?.level === 'confusable' ? ` · ${risk.reason}` : ''}` : 'Site: none'}
      </Text>
      <Text testID="browser-history" style={styles.line}>
        History: {history.history.slice(0, 3).map((h) => h.origin).join(', ') || 'none'}
      </Text>
      {page && (
        <View style={styles.page}>
          <WebView<object>
            key={page.token}
            ref={view}
            testID="browser-view"
            source={{ uri: page.url }}
            injectedJavaScriptBeforeContentLoaded={page.script}
            injectedJavaScriptBeforeContentLoadedForMainFrameOnly
            injectedJavaScriptForMainFrameOnly
            // Every scheme to the check below: with the default list, the WebView opens another app's scheme before it.
            originWhitelist={['*']}
            // In the screen's ScrollView: without it, Android gives the page's swipes to the ScrollView.
            nestedScrollEnabled
            setSupportMultipleWindows={false}
            javaScriptCanOpenWindowsAutomatically={false}
            onShouldStartLoadWithRequest={(r) => {
              if (!isNavigable(r.url)) return false;
              // A top-level page of another site: a new WebView, with a new token.
              if (r.isTopFrame !== false && siteKey(r.url) !== page.site) {
                // At once, before the new script: an answer that comes now goes nowhere.
                live.current = null;
                void open(r.url);
                return false;
              }
              return true;
            }}
            onLoadStart={(e) => {
              // A load that the check above did not see (a back or forward): another site, a new WebView.
              if (siteKey(e.nativeEvent.url) !== page.site) {
                live.current = null;
                void open(e.nativeEvent.url);
              }
            }}
            onNavigationStateChange={(n) => setCurrent(n.url)}
            onMessage={(e) => {
              const { url, data } = e.nativeEvent;
              // The token is this site's only.
              if (siteKey(url) !== page.site) return;
              const asked = page;
              void pageAnswer(requests, url, data, asked.token).then((js) => {
                // To the WebView and the site that asked only: after a change of site, nothing.
                if (js && live.current === asked) view.current?.injectJavaScript(js);
              });
            }}
            onLoadEnd={(e) => void browser.visit(e.nativeEvent.url, e.nativeEvent.title || null).catch(() => {})}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 8 },
  page: { height: 640, borderColor: '#2b3d37', borderWidth: 1, borderRadius: 8, overflow: 'hidden' },
  input: { borderColor: '#2b3d37', borderWidth: 1, borderRadius: 8, padding: 12, color: '#e8f1ee' },
  button: { backgroundColor: '#3ddc97', borderRadius: 8, padding: 14, alignItems: 'center' },
  buttonText: { color: '#06140f', fontWeight: '600' },
  line: { color: '#c7d6d1', fontSize: 14 },
});
