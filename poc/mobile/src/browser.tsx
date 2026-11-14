import { useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import WebView from 'react-native-webview';
import { hostOf, hostRisk, isNavigable, pageAnswer, providerScriptFor, resolveInput, type BrowserService, type SiteRequestsService } from '@ender/sdk';
import { useStore } from '@ender/react';

/**
 * The test host's dapp browser: a WebView with the SDK's provider (`providerScript`, main frame only,
 * before the content), each page message answered by `pageAnswer` with the URL that the WebView
 * reports, https only, and each loaded page in the history. The questions show in the site requests'
 * rows above.
 */
export function DappBrowser({ requests, browser }: { requests: SiteRequestsService; browser: BrowserService }) {
  const view = useRef<WebView>(null);
  const [text, setText] = useState('');
  /** The page that was asked for, with the provider for this WebView and its token. */
  const [page, setPage] = useState<{ url: string; script: string; token: string } | null>(null);
  const [current, setCurrent] = useState('');
  const history = useStore(browser);

  const go = async () => {
    const to = resolveInput(text);
    if (!to) return;
    const { script, token } = await providerScriptFor(requests, to.url);
    setCurrent(to.url);
    setPage({ url: to.url, script, token });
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
      <Pressable testID="browser-go" style={styles.button} onPress={() => void go()}>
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
          <WebView
            key={page.token}
            ref={view}
            testID="browser-view"
            source={{ uri: page.url }}
            injectedJavaScriptBeforeContentLoaded={page.script}
            injectedJavaScriptBeforeContentLoadedForMainFrameOnly
            injectedJavaScriptForMainFrameOnly
            // In the screen's ScrollView: without it, Android gives the page's swipes to the ScrollView.
            nestedScrollEnabled
            setSupportMultipleWindows={false}
            javaScriptCanOpenWindowsAutomatically={false}
            onShouldStartLoadWithRequest={(r) => isNavigable(r.url)}
            onNavigationStateChange={(n) => setCurrent(n.url)}
            onMessage={(e) => {
              const { url, data } = e.nativeEvent;
              void pageAnswer(requests, url, data, page.token).then((js) => {
                if (js) view.current?.injectJavaScript(js);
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
