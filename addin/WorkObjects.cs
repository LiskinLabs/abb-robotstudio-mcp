using System;
using System.Collections.Generic;
using System.Linq;
using ABB.Robotics.Math;
using ABB.Robotics.RobotStudio;
using ABB.Robotics.RobotStudio.Stations;
using Newtonsoft.Json.Linq;

namespace ClaudeBridge
{
    // Station work objects (RAPID wobjdata as placed in the station, Paths & Targets):
    // create or move one, delete some. Station side only: RobotStudio's "Synchronize to RAPID"
    // writes them to the controller.
    public partial class ClaudeBridgeAddIn
    {
        private static IEnumerable<Tuple<VirtualController, RsTask>> WorkObjectTasks(Station station, string controller, string task)
        {
            foreach (VirtualController vc in station.VirtualControllers)
            {
                if (!string.IsNullOrEmpty(controller) && !string.Equals(vc.Name, controller, StringComparison.OrdinalIgnoreCase)) continue;
                foreach (var t in vc.Tasks.Cast<RsTask>().Concat(vc.NonMotionTasks.Cast<RsTask>()))
                    if (string.IsNullOrEmpty(task) || string.Equals(t.Name, task, StringComparison.OrdinalIgnoreCase))
                        yield return Tuple.Create(vc, t);
            }
        }

        private static RsWorkObject FindWorkObject(RsTask task, string name)
        {
            foreach (var d in task.DataDeclarations)
                if (d is RsWorkObject wo && string.Equals(wo.Name, name, StringComparison.OrdinalIgnoreCase)) return wo;
            return null;
        }

        // Rotation from ZYX Euler angles in degrees (R = Rz * Ry * Rx), origin in mm, as a station matrix (metres).
        private static Matrix4 PoseFromEulerMm(double xMm, double yMm, double zMm, double rxDeg, double ryDeg, double rzDeg)
        {
            double a = rxDeg * Math.PI / 180, b = ryDeg * Math.PI / 180, c = rzDeg * Math.PI / 180;
            double ca = Math.Cos(a), sa = Math.Sin(a), cb = Math.Cos(b), sb = Math.Sin(b), cc = Math.Cos(c), sc = Math.Sin(c);
            var xAxis = new Vector3(cc * cb, sc * cb, -sb);
            var yAxis = new Vector3(cc * sb * sa - sc * ca, sc * sb * sa + cc * ca, cb * sa);
            var zAxis = new Vector3(cc * sb * ca + sc * sa, sc * sb * ca - cc * sa, cb * ca);
            return new Matrix4(xAxis, yAxis, zAxis, new Vector3(xMm / 1000, yMm / 1000, zMm / 1000));
        }

        // POST /workobjects/create
        // Body: {"name":"Frame_Reject","module":"CalibData","position":[x,y,z] (mm, station),
        //        "eulerZYX_deg":[rx,ry,rz], "task":"T_ROB1"?, "controller":?, "update":false}
        // Creates the work object in the station (user frame = given pose, object frame = identity).
        // With update=true an existing work object of that name is moved instead (module unchanged).
        private object CreateWorkObject(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var name = (string)req["name"];
            if (string.IsNullOrWhiteSpace(name) || !System.Text.RegularExpressions.Regex.IsMatch(name, "^[A-Za-z][A-Za-z0-9_]{0,31}$"))
                throw new Exception("name must be a RAPID identifier (letter first, letters, digits, _; 32 characters at most)");
            var pos = req["position"] as JArray ?? throw new Exception("position [x,y,z] in mm required");
            if (pos.Count != 3) throw new Exception("position must be [x,y,z]");
            var eul = req["eulerZYX_deg"] as JArray;
            if (eul != null && eul.Count != 3) throw new Exception("eulerZYX_deg must be [rx,ry,rz]");
            bool update = req["update"] != null && (bool)req["update"];

            var tasks = WorkObjectTasks(station, (string)req["controller"], (string)req["task"]).ToList();
            if (tasks.Count == 0) throw new Exception("No matching task");
            if (tasks.Count > 1) throw new Exception("Several tasks match (" + string.Join(", ", tasks.Select(t => t.Item1.Name + "/" + t.Item2.Name)) + "): give task (and controller)");
            var task = tasks[0].Item2;

            var pose = PoseFromEulerMm((double)pos[0], (double)pos[1], (double)pos[2],
                eul != null ? (double)eul[0] : 0, eul != null ? (double)eul[1] : 0, eul != null ? (double)eul[2] : 0);

            var existing = FindWorkObject(task, name);
            if (existing != null && !update) throw new Exception("Work object '" + name + "' already exists in " + task.Name + " (use update=true to move it)");
            string module = (string)req["module"];
            if (existing == null && string.IsNullOrWhiteSpace(module)) throw new Exception("module required for a new work object (e.g. CalibData)");

            RsWorkObject wo = existing;
            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: work object " + name);
            try
            {
                if (wo == null)
                {
                    wo = new RsWorkObject();
                    wo.Name = name;
                    wo.ModuleName = module;
                    wo.Synchronize = true;
                    task.DataDeclarations.Add(wo);
                }
                wo.UserFrame.GlobalMatrix = pose;
            }
            finally
            {
                undo?.EndUndoStep();
            }
            var m = wo.UserFrame.GlobalMatrix;
            var e = m.EulerZYX;
            return new
            {
                success = true,
                created = existing == null,
                name = wo.Name,
                task = task.Name,
                module = wo.ModuleName,
                position = Vec3Mm(m.Translation),
                eulerZYX_deg = new { rx = Math.Round(e.x * 180 / Math.PI, 3), ry = Math.Round(e.y * 180 / Math.PI, 3), rz = Math.Round(e.z * 180 / Math.PI, 3) },
                note = "Station only, one undo step, station not saved. RobotStudio 'Synchronize to RAPID' writes it to the controller."
            };
        }

        // POST /workobjects/delete   Body: {"names":["A","B"], "task":?, "controller":?, "force":false}
        // Deletes station work objects. Refuses one used by an instruction of the station unless force=true.
        private object DeleteWorkObjects(string body)
        {
            var station = GetActiveStation();
            var req = JObject.Parse(body ?? "{}");
            var names = (req["names"] as JArray)?.Select(t => (string)t).ToList() ?? throw new Exception("names [..] required");
            bool force = req["force"] != null && (bool)req["force"];
            var tasks = WorkObjectTasks(station, (string)req["controller"], (string)req["task"]).ToList();

            var found = new List<Tuple<RsTask, RsWorkObject>>();
            var missing = new List<string>();
            foreach (var n in names)
            {
                var hits = tasks.Select(t => Tuple.Create(t.Item2, FindWorkObject(t.Item2, n))).Where(h => h.Item2 != null).ToList();
                if (hits.Count == 0) { missing.Add(n); continue; }
                if (hits.Count > 1) throw new Exception("'" + n + "' exists in several tasks: give task (and controller)");
                found.Add(hits[0]);
            }
            if (missing.Count > 0) throw new Exception("Not found: " + string.Join(", ", missing) + " (nothing deleted)");
            if (!force)
            {
                var used = found.Where(f => { try { return f.Item2.GetReferencingInstructions().Length > 0; } catch { return false; } })
                                .Select(f => f.Item2.Name).ToList();
                if (used.Count > 0) throw new Exception("Used by station instructions: " + string.Join(", ", used) + " (force=true to delete anyway; nothing deleted)");
            }

            var undo = Project.UndoContext;
            undo?.BeginUndoStep("ClaudeBridge: delete work objects");
            try
            {
                foreach (var f in found)
                    if (!f.Item1.DataDeclarations.Remove(f.Item2)) throw new Exception("Removal of '" + f.Item2.Name + "' refused");
            }
            finally
            {
                undo?.EndUndoStep();
            }
            return new
            {
                success = true,
                deleted = found.Select(f => f.Item1.Name + "/" + f.Item2.Name).ToArray(),
                note = "Station only, one undo step, station not saved. A work object still declared in a RAPID module comes back at the next 'Synchronize to station'."
            };
        }
    }
}
