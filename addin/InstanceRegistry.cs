using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using ABB.Robotics.Controllers;
using ABB.Robotics.Controllers.Discovery;
using ABB.Robotics.RobotStudio;
using ABB.Robotics.RobotStudio.Stations;
using Newtonsoft.Json;
using VirtualController = ABB.Robotics.RobotStudio.Stations.VirtualController;

namespace ClaudeBridge
{
    // Several RobotStudio instances on one PC: each add-in takes the first free port from 58080
    // and describes itself in %LOCALAPPDATA%\ClaudeBridge\instances\<pid>.json (port, station,
    // controllers with their RWS port). The MCP server reads these files to pick an instance.
    // The file is rewritten every few seconds (heartbeat) and removed when RobotStudio exits.
    public partial class ClaudeBridgeAddIn
    {
        private const int FirstPort = 58080;
        private const int PortCount = 20;           // 58080..58099
        private const int RegistryPeriodMs = 5000;

        private int _port;
        private Thread _registryThread;
        private string _instanceFile;

        private sealed class ControllerEntry
        {
            public string name;
            public string systemId;
            public int? rwsPort;      // null until the virtual controller has opened its RWS port
            public string rwsUrl;
        }

        private readonly object _registryLock = new object();
        private string _stationName;
        private string _stationFile;
        private List<ControllerEntry> _controllers = new List<ControllerEntry>();
        private readonly DateTime _startedAt = DateTime.UtcNow;

        private static string InstancesDir =>
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                         "ClaudeBridge", "instances");

        // Set when 58080..58099 were all refused and the add-in took a port chosen by Windows.
        private string _portFallbackReason;

        // Binds the first free loopback port. Exclusive use, so a second RobotStudio cannot share it.
        // When the whole range is refused (all taken, or reserved by Windows: WinNAT / Hyper-V
        // reserve port ranges that change at reboot, and binding there fails with "access forbidden"),
        // takes a free port chosen by Windows. The MCP server finds it in the instance file.
        private void BindFirstFreePort()
        {
            Exception last = null;
            for (int p = FirstPort; p < FirstPort + PortCount; p++)
            {
                if (TryBind(p, out last)) return;
            }
            _portFallbackReason = "no free port between " + FirstPort + " and " +
                (FirstPort + PortCount - 1) + " (" + last?.Message + ")";
            if (TryBind(0, out var ex0)) return;
            throw new Exception("ClaudeBridge: " + _portFallbackReason +
                ", and no port from Windows either (" + ex0?.Message + ")");
        }

        private bool TryBind(int port, out Exception error)
        {
            var l = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, port) { ExclusiveAddressUse = true };
            try
            {
                l.Start();
                _listener = l;
                _port = ((System.Net.IPEndPoint)l.LocalEndpoint).Port;
                error = null;
                return true;
            }
            catch (System.Net.Sockets.SocketException ex) { error = ex; return false; }
        }

        private void StartRegistry()
        {
            _instanceFile = Path.Combine(InstancesDir, Process.GetCurrentProcess().Id + ".json");
            AppDomain.CurrentDomain.ProcessExit += (s, e) => RemoveInstanceFile();
            _registryThread = new Thread(() => RegistryLoop(_cts.Token))
            {
                IsBackground = true,
                Name = "ClaudeBridge-Registry"
            };
            _registryThread.Start();
        }

        private void RemoveInstanceFile()
        {
            try { if (_instanceFile != null && File.Exists(_instanceFile)) File.Delete(_instanceFile); } catch { }
        }

        private void RegistryLoop(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                try { RefreshRegistry(); }
                catch (Exception ex) { Logger.AddMessage(new LogMessage("ClaudeBridge registry: " + ex.Message)); }
                if (ct.WaitHandle.WaitOne(RegistryPeriodMs)) break;
            }
            RemoveInstanceFile();
        }

        private void RefreshRegistry()
        {
            // Station and controllers are read on the UI thread; if RobotStudio is busy the previous
            // values are kept and only the heartbeat is updated.
            List<Tuple<string, string>> vcs = null;
            string stationName = null, stationFile = null;
            bool read = false;
            try
            {
                RunOnUIThread(() =>
                {
                    var st = Station.ActiveStation;
                    stationName = st?.Name;
                    stationFile = st?.FileInfo?.FullName;
                    vcs = new List<Tuple<string, string>>();
                    if (st != null)
                        foreach (VirtualController vc in st.VirtualControllers)
                            vcs.Add(Tuple.Create(vc.Name, vc.SystemId));
                    return true;
                }, 3);
                read = true;
            }
            catch (TimeoutException) { }

            if (read)
            {
                // RWS port of each controller of this station, matched by system id (a controller of
                // another RobotStudio may hold port 80). The port can open minutes after the controller.
                Dictionary<Guid, int> ports = new Dictionary<Guid, int>();
                if (vcs.Count > 0)
                {
                    try
                    {
                        var scanner = new NetworkScanner();
                        scanner.Scan();
                        foreach (ControllerInfo ci in scanner.GetControllers())
                            if (ci.IsVirtual && ci.WebServicesPort > 0) ports[ci.SystemId] = ci.WebServicesPort;
                    }
                    catch (Exception ex) { Logger.AddMessage(new LogMessage("ClaudeBridge registry scan: " + ex.Message)); }
                }
                var list = new List<ControllerEntry>();
                foreach (var v in vcs)
                {
                    int? port = null;
                    if (Guid.TryParse(v.Item2, out var g) && ports.TryGetValue(g, out var p)) port = p;
                    list.Add(new ControllerEntry
                    {
                        name = v.Item1,
                        systemId = v.Item2,
                        rwsPort = port,
                        rwsUrl = port.HasValue ? "https://127.0.0.1:" + port.Value : null
                    });
                }
                lock (_registryLock)
                {
                    _stationName = stationName;
                    _stationFile = stationFile;
                    _controllers = list;
                }
            }
            WriteInstanceFile();
        }

        private object InstanceInfo()
        {
            lock (_registryLock)
            {
                return new
                {
                    pid = Process.GetCurrentProcess().Id,
                    port = _port,
                    url = "http://localhost:" + _port,
                    stationName = _stationName,
                    stationFile = _stationFile,
                    controllers = _controllers.ToList(),
                    startedAt = _startedAt.ToString("o"),
                    updatedAt = DateTime.UtcNow.ToString("o")
                };
            }
        }

        private void WriteInstanceFile()
        {
            Directory.CreateDirectory(InstancesDir);
            var tmp = _instanceFile + ".tmp";
            File.WriteAllText(tmp, JsonConvert.SerializeObject(InstanceInfo(), Formatting.Indented));
            File.Move(tmp, _instanceFile, true);
        }

        // RWS port of a station controller as last discovered (null if not known yet).
        private int? KnownRwsPort(string systemId)
        {
            lock (_registryLock)
                return _controllers.FirstOrDefault(c =>
                    string.Equals(c.systemId, systemId, StringComparison.OrdinalIgnoreCase))?.rwsPort;
        }
    }
}
