package io.github.mixlazer.revision;

import android.app.*;
import android.content.*;
import android.graphics.Insets;
import android.net.Uri;
import android.os.*;
import android.security.keystore.*;
import android.text.*;
import android.util.Base64;
import android.view.*;
import android.webkit.*;
import android.widget.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.*;
import java.util.concurrent.*;
import javax.crypto.*;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;

public final class MainActivity extends Activity {
    private static final String HOME = "https://appassets.androidplatform.net/";
    private static final String ALIAS = "revision.api";
    private final Map<String,String> providers = new HashMap<>();
    private final ExecutorService network = Executors.newFixedThreadPool(4);
    private WebView web;
    private SharedPreferences keys;
    private String export;
    private int exportRequest;

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        keys = getSharedPreferences("providers", MODE_PRIVATE);
        try (InputStream in = getAssets().open("providers.json")) {
            JSONObject json = new JSONObject(read(in, 8192));
            for (Iterator<String> i = json.keys(); i.hasNext();) {
                String name = i.next();
                providers.put(json.getString(name), name);
            }
        } catch (Exception e) { throw new IllegalStateException(e); }
        web = new WebView(this);
        FrameLayout frame=new FrameLayout(this);
        frame.setBackgroundColor(0xfff8f7f2);
        frame.addView(web);
        setContentView(frame);
        if (Build.VERSION.SDK_INT >= 35) {
            getWindow().getInsetsController().setSystemBarsAppearance(
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS,
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            frame.setOnApplyWindowInsetsListener((v,w) -> {
                Insets i = w.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(i.left,i.top,i.right,i.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url.toString().startsWith(HOME)) return false;
                if ("https".equals(url.getScheme()) && request.isForMainFrame() && request.hasGesture()) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW,url)); }
                    catch (ActivityNotFoundException ignored) { toast(R.string.failure); }
                }
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (url.startsWith(HOME)) {
                    String file = request.getUrl().getPath().substring(1);
                    if (file.isEmpty()) file = "index.html";
                    if (file.matches("(?:icons/|cards/)?[A-Za-z0-9_-]+\\.(?:html|js|wasm|css|svg)")) {
                        String type = file.endsWith(".js") ? "application/javascript" :
                            file.endsWith(".wasm") ? "application/wasm" :
                            file.endsWith(".css") ? "text/css" : file.endsWith(".svg") ? "image/svg+xml" : "text/html";
                        Map<String,String> headers = new HashMap<>();
                        headers.put("Content-Security-Policy","default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-src 'none'");
                        headers.put("Cache-Control","no-store");
                        headers.put("X-Content-Type-Options","nosniff");
                        try { return new WebResourceResponse(type, file.endsWith(".wasm") ? null : "UTF-8", 200, "OK", headers, getAssets().open(file)); }
                        catch (IOException ignored) {}
                    }
                }
                return new WebResourceResponse("text/plain","UTF-8",403,"Forbidden",null,null);
            }
        });
        web.addJavascriptInterface(new Device(),"RevisionDevice");
        if (Build.VERSION.SDK_INT >= 33) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
            android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,this::onBackPressed);
        web.loadUrl(HOME);
    }

    private static String read(InputStream in, int max) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        for (int n; (n=in.read(buf)) != -1;) {
            if (bytes.size()+n>max) throw new IOException("Size limit");
            bytes.write(buf,0,n);
        }
        return bytes.toString("UTF-8");
    }
    private void toast(int id) { Toast.makeText(this,id,Toast.LENGTH_SHORT).show(); }
    private void reply(int id, int status, String text) {
        runOnUiThread(() -> {
            if (!isDestroyed()) web.evaluateJavascript("window.revisionReply("+id+","+status+","+JSONObject.quote(text)+")",null);
        });
    }

    private synchronized SecretKey master() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey)store.getKey(ALIAS,null);
        KeyGenerator generator = KeyGenerator.getInstance("AES","AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    private String credential(String base, String value) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        if (value != null) {
            c.init(Cipher.ENCRYPT_MODE,master());
            c.updateAAD(base.getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(c.getIV(),Base64.NO_WRAP)+"."+
                Base64.encodeToString(c.doFinal(value.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
        }
        String[] data = keys.getString(base,"").split("\\.");
        c.init(Cipher.DECRYPT_MODE,master(),new GCMParameterSpec(128,Base64.decode(data[0],Base64.NO_WRAP)));
        c.updateAAD(base.getBytes(StandardCharsets.UTF_8));
        return new String(c.doFinal(Base64.decode(data[1],Base64.NO_WRAP)),StandardCharsets.UTF_8);
    }
    private void keyDialog(int id,String base,String language) {
        android.content.res.Configuration locale = new android.content.res.Configuration(getResources().getConfiguration());
        locale.setLocale(Locale.forLanguageTag("ru".equals(language)?"ru":"en"));
        Context ui = createConfigurationContext(locale);
        EditText field = new EditText(this);
        field.setHint(ui.getString(R.string.key));
        field.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        field.setFilters(new InputFilter[]{new InputFilter.LengthFilter(2048)});
        AlertDialog.Builder builder = new AlertDialog.Builder(this)
            .setTitle(providers.get(base)+" · "+ui.getString(R.string.key)).setMessage(base).setView(field)
            .setPositiveButton(ui.getString(R.string.save),(d,which) -> {
                String value=field.getText().toString().trim();
                try {
                    if (!value.matches("[!-~]+") || !keys.edit().putString(base,credential(base,value)).commit()) throw new IOException();
                    reply(id,200,"");
                } catch(Exception e) { toast(R.string.failure); reply(id,400,""); }
            })
            .setNegativeButton(ui.getString(android.R.string.cancel),(d,w)->reply(id,204,""))
            .setOnCancelListener(d->reply(id,204,""));
        if (keys.contains(base)) builder.setNeutralButton(ui.getString(R.string.remove),(d,w)->{
            keys.edit().remove(base).apply();
            reply(id,200,"");
        });
        AlertDialog dialog=builder.create();
        dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        dialog.show();
    }
    private void send(int id,String url,String body) {
        HttpsURLConnection conn=null;
        try {
            String suffix=body==null?"/models":"/chat/completions";
            String base=url.endsWith(suffix)?url.substring(0,url.length()-suffix.length()):"";
            boolean model=providers.containsKey(base);
            URI uri=new URI(url);
            String host=uri.getHost();
            if (!model) {
                if (!"https".equals(uri.getScheme()) || uri.getUserInfo()!=null || uri.getPort()!=-1 || host==null) throw new IOException();
                boolean allowed=body==null ? Arrays.asList("arxiv.org","export.arxiv.org","api.crossref.org","api.openalex.org").contains(host)
                    : "api.semanticscholar.org".equals(host) && "/graph/v1/paper/batch".equals(uri.getPath());
                if (!allowed) throw new IOException();
            }
            conn=(HttpsURLConnection)uri.toURL().openConnection();
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(model?120000:19000);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestProperty("User-Agent","Revision/0.3.16 Android (github.com/Mixlazer)");
            if (model) {
                if (!keys.contains(base)) {reply(id,401,"");return;}
                conn.setRequestProperty("Authorization","Bearer "+credential(base,null));
            }
            if (body!=null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type","application/json");
                try (OutputStream out=conn.getOutputStream()) {out.write(body.getBytes(StandardCharsets.UTF_8));}
            }
            int status=conn.getResponseCode();
            if (status!=200) {reply(id,status,"");return;}
            try (InputStream in=conn.getInputStream()) {reply(id,200,read(in,3200000));}
        } catch (Exception ignored) {reply(id,0,"");}
        finally {if (conn!=null) conn.disconnect();}
    }

    public final class Device {
        @JavascriptInterface public boolean hasKey(String base) {return providers.containsKey(base) && keys.contains(base);}
        @JavascriptInterface public void editKey(int id,String base,String language) {
            if (providers.containsKey(base)) runOnUiThread(()->keyDialog(id,base,language));
            else reply(id,400,"");
        }
        @JavascriptInterface public void request(int id,String url,String body) {network.execute(()->send(id,url,body));}
        @JavascriptInterface public void save(int id,String content) {
            runOnUiThread(()->{
                if (export!=null) {reply(id,409,"");return;}
                export=content;
                exportRequest=id;
                try {
                    startActivityForResult(new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                        .setType("text/markdown").putExtra(Intent.EXTRA_TITLE,"index.md"),1);
                } catch (ActivityNotFoundException e) {export=null;reply(id,500,"");}
            });
        }
    }

    @Override protected void onActivityResult(int request,int result,Intent data) {
        super.onActivityResult(request,result,data);
        if (request!=1 || export==null) return;
        String content=export;
        int id=exportRequest;
        export=null;
        if (result!=RESULT_OK || data==null || data.getData()==null) {reply(id,204,"");return;}
        network.execute(()->{
            try (OutputStream out=getContentResolver().openOutputStream(data.getData(),"wt")) {
                out.write(content.getBytes(StandardCharsets.UTF_8));
            } catch(Exception e) {reply(id,500,"");return;}
            reply(id,200,"");
        });
    }
    @Override public void onBackPressed() {
        web.evaluateJavascript("(()=>{const d=document.querySelector('dialog[open]');if(!d)return false;d.close();return true})()",handled->{
            if (!"true".equals(handled)) {if (web.canGoBack()) web.goBack();else moveTaskToBack(true);}
        });
    }
    @Override protected void onDestroy() {
        web.removeJavascriptInterface("RevisionDevice");
        network.shutdownNow();
        web.destroy();
        super.onDestroy();
    }
}
