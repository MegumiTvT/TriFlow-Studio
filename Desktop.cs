using System;
using System.IO;
using System.Linq;
using System.Drawing;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

class Desktop : Form {
 [DllImport("user32")] static extern bool ReleaseCapture();
 [DllImport("user32")] static extern IntPtr SendMessage(IntPtr h,int msg,int w,int l);
 [DllImport("user32")] static extern bool SetProcessDPIAware();
 [DllImport("kernel32")] static extern IntPtr CreateJobObject(IntPtr a,string n);
 [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr j,int k,IntPtr info,int size);
 [DllImport("kernel32")] static extern bool AssignProcessToJobObject(IntPtr j,IntPtr p);
 [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
 IntPtr job;
 Process hub;
 WebView2 view=new WebView2();
 NotifyIcon tray=new NotifyIcon();
 bool quit, smoke;
 int errors;
 string origin;
 const string evidence="data/smoke-result.txt";
 void Log(string s){ if(smoke)File.AppendAllText(evidence,s+Environment.NewLine); }
 [STAThread] static void Main(string[] args){
   SetProcessDPIAware();
   Application.EnableVisualStyles();
   bool first;
   using(var guard=new Mutex(true,@"Local\TriFlowStudio"+(args.Contains("--smoke")?"Smoke":""),out first)){
     if(first) Application.Run(new Desktop(args.Contains("--smoke")));
   }
 }
 public Desktop(bool testing){
   smoke=testing;
   Directory.SetCurrentDirectory(AppDomain.CurrentDomain.BaseDirectory);
   Directory.CreateDirectory("data");
   if(smoke) File.WriteAllText(evidence,"");
   Text="TriFlow Studio";
   FormBorderStyle=FormBorderStyle.None;
   StartPosition=FormStartPosition.Manual;
   var display=smoke?Screen.AllScreens.FirstOrDefault(s=>!s.Primary)??Screen.PrimaryScreen:Screen.PrimaryScreen;
   var area=display.WorkingArea;
   int w=Math.Min(area.Width,1480),h=Math.Min(area.Height,940);
   Bounds=new Rectangle(area.X+(area.Width-w)/2,area.Y+(area.Height-h)/2,w,h);
   Log("screen primary="+display.Primary+" "+Bounds);
   view.Dock=DockStyle.Fill;
   view.DefaultBackgroundColor=Color.Transparent;
   Controls.Add(view);
   var menu=new ContextMenuStrip();
   menu.Items.Add("显示主窗口",null,(s,e)=>Restore());
   menu.Items.Add("退出应用",null,(s,e)=>ExitApp());
   tray.Text=Text;
   Icon appIcon=File.Exists("app.ico")?new Icon("app.ico"):(Icon.ExtractAssociatedIcon(Application.ExecutablePath)??SystemIcons.Application);
   Icon=appIcon;
   tray.Icon=appIcon;tray.ContextMenuStrip=menu;
   tray.DoubleClick+=(s,e)=>Restore();tray.Visible=true;
   FormClosing+=(s,e)=>{if(!quit&&e.CloseReason==CloseReason.UserClosing){e.Cancel=true;Hide();}};
   FormClosed+=(s,e)=>{
     SystemEvents.UserPreferenceChanged-=ThemeChanged;
     tray.Visible=false;tray.Dispose();view.Dispose();
     if(hub!=null&&!hub.HasExited){hub.StandardInput.Close();hub.WaitForExit(4000);}
     if(job!=IntPtr.Zero)CloseHandle(job);
     Log("shutdown hubExited="+(hub==null||hub.HasExited));
   };
   Shown+=Launch;
 }
 void Restore(){Show();if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;Activate();}
 void ExitApp(){quit=true;Close();}
 void ThemeChanged(object sender,UserPreferenceChangedEventArgs args){
   if(!IsDisposed&&IsHandleCreated)BeginInvoke(new Action(()=>{
     using(var k=Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")){
       if(k!=null&&view.CoreWebView2!=null)view.CoreWebView2.PostWebMessageAsJson("{\"resolved\":\""+(Convert.ToInt32(k.GetValue("AppsUseLightTheme",1))==0?"dark":"light")+"\"}");
     }
   }));
 }
 [DllImport("user32")] static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32")] static extern bool ShowWindowAsync(IntPtr h,int command);
 [DllImport("user32")] static extern bool IsIconic(IntPtr h);
 void Command(string cmd){
   if(cmd=="agy"){
     foreach(var app in Process.GetProcessesByName("Antigravity")){
       var window=app.MainWindowHandle;
       if(window==IntPtr.Zero)continue;
       if(IsIconic(window))ShowWindowAsync(window,9);
       SetForegroundWindow(window);
       return;
     }
     view.CoreWebView2.PostWebMessageAsJson("{\"agyMissing\":true}");
   }
   if(cmd=="min")WindowState=FormWindowState.Minimized;
   if(cmd=="max"){
     if(WindowState==FormWindowState.Normal){
       var s=Screen.FromControl(this);
       MaximizedBounds=new Rectangle(Point.Empty,s.WorkingArea.Size);
       WindowState=FormWindowState.Maximized;
     }else WindowState=FormWindowState.Normal;
   }
   if(cmd=="hide")Hide();
   if(cmd=="drag"&&WindowState==FormWindowState.Normal){ReleaseCapture();SendMessage(Handle,0xA1,2,0);}
 }
 string ResolveNode(){
   string bundled=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"runtime","node.exe");
   if(File.Exists(bundled))return bundled;
   string pathEnv=Environment.GetEnvironmentVariable("PATH")??"";
   foreach(var dir in pathEnv.Split(Path.PathSeparator)){
     if(string.IsNullOrWhiteSpace(dir))continue;
     try{
       string candidate=Path.Combine(dir.Trim(),"node.exe");
       if(File.Exists(candidate))return candidate;
     }catch{}
   }
   foreach(var fallback in new[]{
     Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),"nodejs","node.exe"),
     Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Programs","nodejs","node.exe"),
     Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),"scoop","apps","nodejs-lts","current","node.exe")
   }){
     if(File.Exists(fallback))return fallback;
   }
   throw new FileNotFoundException("未找到 Node.js，请安装 Node.js 20+ 或将 node.exe 放入 runtime 目录。");
 }
 async void Launch(object sender,EventArgs args){
  try{
   job=CreateJobObject(IntPtr.Zero,null);
   var info=Marshal.AllocHGlobal(144);
   Marshal.Copy(new byte[144],0,info,144);Marshal.WriteInt32(info,16,0x2000);
   bool set=SetInformationJobObject(job,9,info,144);
   Marshal.FreeHGlobal(info);
   if(!set)throw new Exception("Job initialization");
   string nodeExe=ResolveNode();
   var start=new ProcessStartInfo(nodeExe,"hub.mjs"+(smoke?" --smoke":"")){
    UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true};
   hub=Process.Start(start);
   hub.BeginErrorReadLine();
   if(!AssignProcessToJobObject(job,hub.Handle))throw new Exception("Hub job");
   var line=hub.StandardOutput.ReadLineAsync();
   if(await Task.WhenAny(line,Task.Delay(35000))!=line||line.Result==null)throw new Exception("Hub startup");
   var url=new Uri(line.Result);
   origin=url.GetLeftPart(UriPartial.Authority);
   Log("origin="+origin+" pid="+hub.Id);
   var env=await CoreWebView2Environment.CreateAsync(null,Path.GetFullPath(smoke?"data/smoke-web":"data/web"));
   await view.EnsureCoreWebView2Async(env);
   var web=view.CoreWebView2;
   Log("WebView2 "+env.BrowserVersionString);
   web.Settings.AreDevToolsEnabled=false;
   web.Settings.AreDefaultContextMenusEnabled=false;
   web.Settings.AreHostObjectsAllowed=false;
   web.NavigationStarting+=(s,e)=>{if(!e.Uri.StartsWith(origin+"/",StringComparison.Ordinal))e.Cancel=true;};
   web.NewWindowRequested+=(s,e)=>e.Handled=true;
   web.WebMessageReceived+=(s,e)=>{if(e.Source.StartsWith(origin+"/"))Command(e.TryGetWebMessageAsString());};
   SystemEvents.UserPreferenceChanged+=ThemeChanged;
   if(smoke){
    await web.CallDevToolsProtocolMethodAsync("Runtime.enable","{}");
    await web.CallDevToolsProtocolMethodAsync("Log.enable","{}");
    foreach(string eventName in new[]{"Runtime.exceptionThrown","Runtime.consoleAPICalled","Log.entryAdded"}){
      web.GetDevToolsProtocolEventReceiver(eventName).DevToolsProtocolEventReceived+=(s,e)=>{
        if(eventName=="Runtime.exceptionThrown"||e.ParameterObjectAsJson.Contains("\"error\"")||e.ParameterObjectAsJson.Contains("\"warning\"")){
         errors++;Log(eventName);
        }
      };
    }
   }
   web.Navigate(url.AbsoluteUri);
   if(smoke)await Test(web);
  }catch(Exception e){
    Log("FAIL "+e.GetType().Name+" "+e.HResult);
    if(!smoke)MessageBox.Show("启动失败，请检查 Node、Hub 数据和 WebView2。"+e.GetType().Name);
    ExitApp();
  }
 }
 async Task Test(CoreWebView2 web){
   for(int i=0;i<80;i++){
     await Task.Delay(150);
     if(await web.ExecuteScriptAsync("document.body?.dataset.ready==='yes'")=="true")break;
   }
   Log(await web.ExecuteScriptAsync("document.body.dataset.ready"));
   await web.ExecuteScriptAsync(File.ReadAllText("smoke.js"));
   for(int i=0;i<150;i++){
     await Task.Delay(150);
     if(await web.ExecuteScriptAsync("!!window.testResult")=="true")break;
   }
   Log(await web.ExecuteScriptAsync("window.testResult"));
   foreach(string theme in new[]{"dark","light"}){
     await web.CallDevToolsProtocolMethodAsync("Emulation.setEmulatedMedia","{\"features\":[{\"name\":\"prefers-color-scheme\",\"value\":\""+theme+"\"}]}");
     await Task.Delay(650);
     Log("emulated="+theme+" resolved="+await web.ExecuteScriptAsync("document.documentElement.dataset.resolvedTheme"));
     if(theme=="dark")using(var dark=File.Create("data/smoke-dark.png"))await web.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,dark);
   }
   using(var file=File.Create("data/smoke.png"))await web.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,file);
   Log(await web.ExecuteScriptAsync("document.querySelector('.group-link[data-engine=agy]').click();document.querySelectorAll('.group-option').length"));
   await Task.Delay(700);
   using(var settings=File.Create("data/smoke-settings.png"))await web.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png,settings);
   await web.ExecuteScriptAsync("closeModal()");
   foreach(int i in new[]{1,1,0,2}){
     await web.ExecuteScriptAsync("document.querySelectorAll('.win-btn')["+i+"].click()");
     await Task.Delay(350);
     Log("control="+i+" visible="+Visible+" state="+WindowState+" bounds="+Bounds);
     if(i==0||i==2)tray.ContextMenuStrip.Items[0].PerformClick();
   }
   Log("trayRestore="+Visible+" errors="+errors);
   tray.ContextMenuStrip.Items[1].PerformClick();
 }
}
