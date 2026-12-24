package com.coresim.lab;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.PorterDuff;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

public class MainActivity extends Activity {

    private static final String SITE_HOST = "shilei-c.github.io";
    private static final String SITE_PREFIX = "/core-sim-lab";
    private static final String BASE_URL = "https://" + SITE_HOST + SITE_PREFIX + "/";
    private static final int TAB_ACTIVE = Color.parseColor("#E8833A");
    private static final int TAB_INACTIVE = Color.parseColor("#8B96A8");

    private static final String[] SECTION_KEYS = {
            "实时交易信号", "策略收益总览", "每次成交明细", "近 1 年收益 TOP10"
    };

    private WebView webView;
    private ProgressBar progress;
    private SwipeRefreshLayout swipeRefresh;
    private final LinearLayout[] tabViews = new LinearLayout[4];
    private final ImageView[] tabIcons = new ImageView[4];
    private final TextView[] tabLabels = new TextView[4];

    private boolean pageErrorShown = false;
    private boolean pageLoaded = false;
    private boolean syncEnabled = true;
    private int activeTab = 0;
    private int pendingTab = -1;
    private final Handler uiHandler = new Handler(Looper.getMainLooper());

    public class NavBridge {
        @JavascriptInterface
        public void sync(int index) {
            if (syncEnabled) {
                runOnUiThread(() -> selectTab(index));
            }
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        webView = findViewById(R.id.webview);
        progress = findViewById(R.id.progress);
        swipeRefresh = findViewById(R.id.refresh);

        tabViews[0] = findViewById(R.id.tabSignal);
        tabViews[1] = findViewById(R.id.tabProfit);
        tabViews[2] = findViewById(R.id.tabTrades);
        tabViews[3] = findViewById(R.id.tabTop);
        tabIcons[0] = findViewById(R.id.iconSignal);
        tabIcons[1] = findViewById(R.id.iconProfit);
        tabIcons[2] = findViewById(R.id.iconTrades);
        tabIcons[3] = findViewById(R.id.iconTop);
        tabLabels[0] = findViewById(R.id.labelSignal);
        tabLabels[1] = findViewById(R.id.labelProfit);
        tabLabels[2] = findViewById(R.id.labelTrades);
        tabLabels[3] = findViewById(R.id.labelTop);

        for (int i = 0; i < 4; i++) {
            final int index = i;
            tabViews[i].setOnClickListener(v -> {
                selectTab(index);
                syncEnabled = false;
                uiHandler.removeCallbacksAndMessages(null);
                uiHandler.postDelayed(() -> syncEnabled = true, 900);
                if (pageLoaded) {
                    scrollToTab(index, true);
                } else {
                    pendingTab = index;
                }
            });
        }
        selectTab(0);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString() + " CoreSimLabApp/1.1");
        CookieManager.getInstance().setAcceptCookie(true);
        webView.addJavascriptInterface(new NavBridge(), "NavBridge");

        swipeRefresh.setColorSchemeColors(TAB_ACTIVE);
        swipeRefresh.setProgressBackgroundColorSchemeColor(Color.WHITE);
        swipeRefresh.setOnRefreshListener(() -> {
            swipeRefresh.setRefreshing(true);
            loadSite();
        });

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme();
                if (("http".equals(scheme) || "https".equals(scheme))
                        && SITE_HOST.equals(uri.getHost())
                        && uri.getPath() != null
                        && uri.getPath().startsWith(SITE_PREFIX)) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) {
                }
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                pageErrorShown = false;
                pageLoaded = false;
                progress.setVisibility(View.VISIBLE);
                progress.setProgress(0);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                pageLoaded = true;
                progress.setVisibility(View.GONE);
                swipeRefresh.setRefreshing(false);
                injectScrollSync();
                if (pendingTab >= 0) {
                    scrollToTab(pendingTab, false);
                    pendingTab = -1;
                } else if (activeTab > 0) {
                    // 下拉刷新后恢复到当前所在栏目
                    scrollToTab(activeTab, false);
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !pageErrorShown) {
                    pageErrorShown = true;
                    pageLoaded = false;
                    swipeRefresh.setRefreshing(false);
                    showOfflinePage();
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                if (newProgress >= 100) {
                    progress.setVisibility(View.GONE);
                } else {
                    progress.setVisibility(View.VISIBLE);
                    progress.setProgress(newProgress);
                }
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                result.confirm();
                return true;
            }
        });

        loadSite();
    }

    private void selectTab(int index) {
        if (index < 0 || index >= 4) return;
        activeTab = index;
        for (int i = 0; i < 4; i++) {
            int color = (i == index) ? TAB_ACTIVE : TAB_INACTIVE;
            tabIcons[i].setColorFilter(color, PorterDuff.Mode.SRC_IN);
            tabLabels[i].setTextColor(color);
        }
    }

    private void scrollToTab(int index, boolean smooth) {
        if (index < 0 || index >= 4) return;
        String js = "javascript:(function(){"
                + "var keys=['" + SECTION_KEYS[0] + "','" + SECTION_KEYS[1] + "','"
                + SECTION_KEYS[2] + "','" + SECTION_KEYS[3] + "'];"
                + "var hs=document.querySelectorAll('h2');var y=0;"
                + "for(var i=0;i<hs.length;i++){"
                + "if(hs[i].textContent.indexOf(keys[" + index + "])>=0){"
                + "var n=hs[i].parentElement||hs[i];"
                + "y=n.getBoundingClientRect().top+window.pageYOffset-8;break;}}"
                + "window.scrollTo({top:Math.max(0,y),behavior:'" + (smooth ? "smooth" : "auto") + "'});"
                + "})()";
        webView.loadUrl(js);
    }

    private void injectScrollSync() {
        String js = "javascript:(function(){"
                + "if(window.__navSyncInstalled)return;"
                + "window.__navSyncInstalled=true;"
                + "var keys=['" + SECTION_KEYS[0] + "','" + SECTION_KEYS[1] + "','"
                + SECTION_KEYS[2] + "','" + SECTION_KEYS[3] + "'];"
                + "function pos(k){var hs=document.querySelectorAll('h2');"
                + "for(var i=0;i<hs.length;i++){if(hs[i].textContent.indexOf(k)>=0){"
                + "var n=hs[i].parentElement||hs[i];"
                + "return n.getBoundingClientRect().top+window.pageYOffset-8;}}return 0;}"
                + "var ys=null;function recalc(){ys=keys.map(pos);}"
                + "function sync(){if(!ys)recalc();var y=window.scrollY+120,idx=0;"
                + "for(var i=0;i<ys.length;i++){if(y>=ys[i]-40)idx=i;}"
                + "if(window.NavBridge)window.NavBridge.sync(idx);}"
                + "window.addEventListener('scroll',sync,{passive:true});"
                + "window.addEventListener('resize',recalc,{passive:true});"
                + "setTimeout(function(){recalc();sync();},600);"
                + "setTimeout(function(){recalc();sync();},1800);"
                + "})()";
        webView.loadUrl(js);
    }

    private void loadSite() {
        // 每次打开带时间戳，避免 WebView 缓存导致看到旧数据
        webView.loadUrl(BASE_URL + "?t=" + System.currentTimeMillis());
    }

    private void showOfflinePage() {
        String title = getString(R.string.offline_title);
        String body = getString(R.string.offline_body);
        String retry = getString(R.string.offline_retry);
        String html = "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                + "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;"
                + "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#f5f5f7;color:#1c1e21}"
                + ".card{text-align:center;padding:32px;max-width:320px}h1{font-size:20px;margin:0 0 12px}"
                + "p{font-size:14px;color:#6b7280;line-height:1.6;margin:0 0 24px}"
                + "button{border:0;border-radius:10px;background:#e8833a;color:#fff;font-size:15px;padding:12px 28px}"
                + "</style></head><body><div class='card'><h1>" + title + "</h1><p>" + body + "</p>"
                + "<button onclick='location.href=\"" + BASE_URL + "\"'>" + retry + "</button></div></body></html>";
        webView.loadDataWithBaseURL(BASE_URL, html, "text/html", "UTF-8", null);
    }

    @Override
    public void onBackPressed() {
        if (webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        webView.destroy();
        super.onDestroy();
    }
}
