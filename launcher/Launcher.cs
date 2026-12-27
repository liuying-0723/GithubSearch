using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

class Launcher
{
    // 内嵌资源名，需与 build-launcher.ps1 的 /resource 参数一致
    const string CoreRes = "ghcore";
    const string LoaderRes = "ghloader";

    static string AppDir()
    {
        string dir = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "GithubSearch", "app");
        Directory.CreateDirectory(dir);
        return dir;
    }

    static void Extract(string resource, string path)
    {
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream(resource))
        {
            if (s == null) throw new Exception("缺少内置资源：" + resource);
            using (GZipStream gz = new GZipStream(s, CompressionMode.Decompress))
            using (FileStream f = File.Create(path))
            {
                gz.CopyTo(f);
            }
        }
    }


    static string DecodeLegacyToken(string value)
    {
        try
        {
            if (value.StartsWith("ghp_") || value.StartsWith("github_pat_")) return value;
            byte[] raw = Convert.FromBase64String(value);
            byte[] plain = ProtectedData.Unprotect(raw, null, DataProtectionScope.CurrentUser);
            string token = Encoding.UTF8.GetString(plain).Trim();
            return (token.StartsWith("ghp_") || token.StartsWith("github_pat_")) ? token : "";
        }
        catch { return ""; }
    }

    static void MigrateLegacyToken(string dir)
    {
        try
        {
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\ghsearch"))
            {
                if (key == null) return;
                string encrypted = key.GetValue("Token") as string;
                if (String.IsNullOrWhiteSpace(encrypted)) return;
                string token = DecodeLegacyToken(encrypted);
                if (token.Length == 0) return;
                string path = Path.Combine(dir, "tauri_settings.json");
                JavaScriptSerializer json = new JavaScriptSerializer();
                if (File.Exists(path))
                {
                    string text = File.ReadAllText(path, Encoding.UTF8);
                    var obj = json.Deserialize<System.Collections.Generic.Dictionary<string, object>>(text);
                    if (obj == null) return;
                    string old = obj.ContainsKey("token") ? Convert.ToString(obj["token"]) : "";
                    if (!String.IsNullOrWhiteSpace(old)) return;
                    obj["token"] = token;
                    File.WriteAllText(path, json.Serialize(obj), Encoding.UTF8);
                }
                else
                {
                    var obj = new System.Collections.Generic.Dictionary<string, object>();
                    obj["download_dir"] = dir;
                    obj["speed_kb"] = 0;
                    obj["close_to_tray"] = true;
                    obj["token"] = token;
                    obj["ai_url"] = "https://api.deepseek.com/chat/completions";
                    obj["ai_model"] = "deepseek-chat";
                    obj["ai_key"] = "";
                    File.WriteAllText(path, json.Serialize(obj), Encoding.UTF8);
                }
            }
        }
        catch { }
    }
    static int Main()
    {
        try
        {
            string dir = AppDir();
            MigrateLegacyToken(dir);
            string core = Path.Combine(dir, "GithubSearchCore.exe");
            string loader = Path.Combine(dir, "WebView2Loader.dll");

            // 重新编译内核后，请同步修改这两个长度（或改成按版本目录释放）
            if (!File.Exists(core) || new FileInfo(core).Length != 7432704)
                Extract(CoreRes, core);
            if (!File.Exists(loader) || new FileInfo(loader).Length != 160880)
                Extract(LoaderRes, loader);

            ProcessStartInfo psi = new ProcessStartInfo(core);
            psi.WorkingDirectory = dir;
            psi.UseShellExecute = false;
            Process.Start(psi);
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show("启动失败：" + ex.Message, "GithubSearch",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}