using System;
using System.Collections.Generic;
using System.Linq;
using ABB.Robotics.Math;
using ABB.Robotics.RobotStudio.Stations;
using Newtonsoft.Json.Linq;

namespace ClaudeBridge
{
    // Reachability of robot targets without running RAPID: inverse kinematics of the station
    // mechanism, then a check of every joint against its limits (including limits that depend on
    // the other joints, e.g. the axis 2 / axis 3 coupling of a palletizer).
    //
    // POST /robot/reach
    //   task, mechanism         optional: task of the robot (default: first motion task), or a mechanism name
    //   tool  {trans:[x,y,z] mm, rot:[q1..q4]}        robot-held tool frame (tooldata.tframe)
    //   wobj  {uframe:{trans,rot}, oframe:{trans,rot}} fixed work object (default: identity = wobj0)
    //   points [{name?, x, y, z, q:[q1..q4]}]          mode "check"
    //   scan  {positions:[{x,y}], q, zMin, zMax, step, tolerance}   mode "scan": reachable Z along a vertical line
    public partial class ClaudeBridgeAddIn
    {
        private const int ReachMaxEvaluations = 20000;

        private sealed class ReachContext
        {
            public Mechanism Mech;
            public JointType[] Types;
            public Matrix4 ToolMat;      // flange → TCP, metres
            public Matrix4 WobjToRef;    // wobj → frame expected by the IK (station or robot base), metres
            public string PoseFrame;     // "station" or "robot base"
            public double[] Ext = new double[0];
            public int Evaluations;
        }

        private sealed class ReachResult
        {
            public bool Reachable;
            public double[] Joints;      // radians / metres, null when no IK solution
            public string Reason;
            public int LimitingJoint;    // 0-based, -1 if none
            public double LimitingMargin; // degrees / mm, smallest distance to a limit
            public double[] Mins, Maxs;
            public double ResidualMm;
        }

        private double K(ReachContext c, int i) => c.Types[i] == JointType.Prismatic ? 1000.0 : 180.0 / Math.PI;

        private static Matrix4 FrameFromJson(JToken t, string what)
        {
            if (t == null || t.Type == JTokenType.Null) return Matrix4.Identity;
            var tr = t["trans"] as JArray ?? throw new Exception(what + ".trans [x,y,z] required");
            var rot = t["rot"] as JArray ?? throw new Exception(what + ".rot [q1,q2,q3,q4] required");
            if (tr.Count != 3 || rot.Count != 4) throw new Exception(what + ": trans needs 3 values, rot 4");
            return PoseMatrix((double)tr[0], (double)tr[1], (double)tr[2], rot.Select(v => (double)v).ToArray(), what);
        }

        // RAPID pose (mm, quaternion q1=w) → Matrix4 in metres.
        private static Matrix4 PoseMatrix(double x, double y, double z, double[] q, string what)
        {
            if (q == null || q.Length != 4) throw new Exception(what + ": quaternion [q1,q2,q3,q4] required");
            var n = Math.Sqrt(q.Sum(v => v * v));
            if (Math.Abs(n - 1) > 0.01) throw new Exception(what + ": quaternion not normalised (norm " + n.ToString("0.####") + ")");
            var quat = new Quaternion(q[0] / n, q[1] / n, q[2] / n, q[3] / n);
            return new Matrix4(new Vector3(x / 1000.0, y / 1000.0, z / 1000.0), quat);
        }

        private static double Dist(Matrix4 a, Matrix4 b)
        {
            var d = a.Translation - b.Translation;
            return Math.Sqrt(d.x * d.x + d.y * d.y + d.z * d.z);
        }

        private ReachContext ReachSetup(JObject req)
        {
            var station = GetActiveStation();
            Mechanism mech;
            RsTask task = null;
            var mechName = (string)req["mechanism"];
            if (!string.IsNullOrEmpty(mechName))
            {
                mech = ResolveObject(station, mechName) as Mechanism ?? throw new Exception("'" + mechName + "' is not a mechanism");
                task = mech.Task;
            }
            else
            {
                var ctrl = GetController();
                var taskName = (string)req["task"];
                task = string.IsNullOrEmpty(taskName)
                    ? ctrl.Tasks.Cast<RsTask>().FirstOrDefault(t => t.Mechanism != null) ?? throw new Exception("No motion task with a robot in controller '" + ctrl.Name + "'")
                    : FindTask(ctrl, taskName);
                mech = task.Mechanism ?? throw new Exception("Task '" + task.Name + "' has no mechanism");
            }

            // RAPID world = task frame (station coordinates). Without a task, station = world.
            var taskFrame = task != null ? task.Frame : Matrix4.Identity;
            var uf = FrameFromJson(req["wobj"]?["uframe"], "wobj.uframe");
            var of = FrameFromJson(req["wobj"]?["oframe"], "wobj.oframe");
            var wobjStation = taskFrame.Multiply(uf).Multiply(of);

            // Which frame does the IK expect? Forward kinematics of the current joints tells:
            // compare it with the flange as placed in the station.
            var cur = mech.GetJointValues();
            var fk = mech.CalculateForwardKinematics(cur, out _);
            var flange = mech.GetFlange(0).GlobalMatrix;
            var baseGlobal = mech.Transform.GlobalMatrix;
            var flangeInBase = baseGlobal.InverseRigid().Multiply(flange);
            string poseFrame;
            Matrix4 wobjToRef;
            if (Dist(fk, flange) < 1e-4) { poseFrame = "station"; wobjToRef = wobjStation; }
            else if (Dist(fk, flangeInBase) < 1e-4) { poseFrame = "robot base"; wobjToRef = baseGlobal.InverseRigid().Multiply(wobjStation); }
            else throw new Exception("Cannot tell the frame of the mechanism kinematics: forward kinematics "
                + Mm(fk.Translation) + " matches neither the flange in the station " + Mm(flange.Translation)
                + " nor in the robot base " + Mm(flangeInBase.Translation));

            // Right after a station opens, while its virtual controller starts, the IK finds no
            // solution anywhere: every point would come out unreachable. The current pose must solve.
            bool ready;
            try { ready = mech.CalculateInverseKinematics(fk, cur, new double[0], Matrix4.Identity, false, out _); }
            catch { ready = false; }
            if (!ready)
                throw new Exception("Inverse kinematics not ready: it finds no solution even for the robot's current pose. "
                    + "The virtual controller may still be starting: retry in a few seconds.");

            return new ReachContext
            {
                Mech = mech,
                Types = mech.GetJointTypes(),
                ToolMat = FrameFromJson(req["tool"], "tool"),
                WobjToRef = wobjToRef,
                PoseFrame = poseFrame,
            };
        }

        private static double[] Mm(Vector3 v) => new[] { Math.Round(v.x * 1000, 2), Math.Round(v.y * 1000, 2), Math.Round(v.z * 1000, 2) };

        private ReachResult ReachAt(ReachContext c, Matrix4 targetInWobj, double[] reference)
        {
            if (++c.Evaluations > ReachMaxEvaluations)
                throw new Exception("More than " + ReachMaxEvaluations + " inverse kinematics evaluations in one request: use a larger step or fewer points");
            var pose = c.WobjToRef.Multiply(targetInWobj);
            var r = new ReachResult { LimitingJoint = -1 };
            double[] j;
            bool ok;
            try { ok = c.Mech.CalculateInverseKinematics(pose, reference, c.Ext, c.ToolMat, false, out j); }
            catch (Exception ex) { ok = false; j = null; r.Reason = "inverse kinematics error: " + ex.Message; }
            if (!ok || j == null)
            {
                r.Reason ??= "no inverse kinematics solution: outside the robot's working range or joint limits";
                return r;
            }
            r.Joints = j;

            // Check the solution really lands on the target (guards against frame mistakes).
            var fk = c.Mech.CalculateForwardKinematics(j, out var fkRes);
            r.ResidualMm = Dist(fk.Multiply(c.ToolMat), pose) * 1000;

            // Joint limits at this pose (dependent limits included).
            double[] mins, maxs;
            try { c.Mech.GetJointLimits(j, out mins, out maxs); }
            catch { c.Mech.GetJointLimits(out mins, out maxs); }
            r.Mins = mins; r.Maxs = maxs;
            double best = double.MaxValue;
            var outside = new List<string>();
            for (int i = 0; i < j.Length && i < mins.Length; i++)
            {
                var k = K(c, i);
                double lo = (j[i] - mins[i]) * k, hi = (maxs[i] - j[i]) * k;
                double m = Math.Min(lo, hi);
                if (m < best) { best = m; r.LimitingJoint = i; }
                if (m < -1e-6)
                    outside.Add("axis " + (i + 1) + " = " + (j[i] * k).ToString("0.##") + " outside [" + (mins[i] * k).ToString("0.##") + ", " + (maxs[i] * k).ToString("0.##") + "]");
            }
            r.LimitingMargin = best;
            if (outside.Count > 0) { r.Reason = "joint limit: " + string.Join("; ", outside); return r; }
            if (fkRes != ForwardKinematicsResult.InsideLimits) { r.Reason = "forward kinematics reports " + fkRes; return r; }
            if (r.ResidualMm > 1.0) { r.Reason = "inverse kinematics solution misses the target by " + r.ResidualMm.ToString("0.#") + " mm"; return r; }
            r.Reachable = true;
            return r;
        }

        private object ReachJson(ReachContext c, ReachResult r)
        {
            var d = new Dictionary<string, object> { ["reachable"] = r.Reachable };
            if (r.Reason != null) d["reason"] = r.Reason;
            if (r.Joints != null)
            {
                d["joints"] = r.Joints.Select((v, i) => Math.Round(v * K(c, i), 3)).ToArray();
                if (r.LimitingJoint >= 0)
                    d["closestLimit"] = new
                    {
                        axis = r.LimitingJoint + 1,
                        margin = Math.Round(r.LimitingMargin, 3),
                        min = Math.Round(r.Mins[r.LimitingJoint] * K(c, r.LimitingJoint), 3),
                        max = Math.Round(r.Maxs[r.LimitingJoint] * K(c, r.LimitingJoint), 3),
                    };
            }
            return d;
        }

        private object CheckReach(string body)
        {
            var req = JObject.Parse(body ?? "{}");
            var c = ReachSetup(req);
            var reference = c.Mech.GetJointValues();
            MechLimits(c, out var staticLimits);

            object result;
            if (req["scan"] is JObject scan) result = ScanReach(c, scan, reference);
            else
            {
                var points = req["points"] as JArray ?? throw new Exception("points[] or scan required");
                var rows = new List<object>();
                foreach (var p in points)
                {
                    var q = (p["q"] as JArray)?.Select(v => (double)v).ToArray();
                    var target = PoseMatrix((double)p["x"], (double)p["y"], (double)p["z"], q, "point " + (rows.Count + 1));
                    var r = ReachAt(c, target, reference);
                    var row = (Dictionary<string, object>)ReachJson(c, r);
                    row = new Dictionary<string, object>
                    {
                        ["name"] = (string)p["name"] ?? ("p" + (rows.Count + 1)),
                        ["x"] = (double)p["x"], ["y"] = (double)p["y"], ["z"] = (double)p["z"],
                    }.Concat(row).ToDictionary(kv => kv.Key, kv => kv.Value);
                    rows.Add(row);
                }
                result = rows;
            }

            return new
            {
                mechanism = c.Mech.Name,
                kinematicsFrame = c.PoseFrame,
                units = "joints in degrees (rotational) / mm (linear); margin = distance to the closest limit",
                jointLimits = staticLimits,
                evaluations = c.Evaluations,
                results = result,
            };
        }

        private void MechLimits(ReachContext c, out object limits)
        {
            c.Mech.GetJointLimits(out var mins, out var maxs);
            limits = c.Types.Select((t, i) => new { axis = i + 1, type = t.ToString(), min = Math.Round(mins[i] * K(c, i), 3), max = Math.Round(maxs[i] * K(c, i), 3) }).ToArray();
        }

        // Reachable Z along vertical lines: sample from zMin to zMax by step, then refine each
        // reachable / unreachable boundary by bisection down to the tolerance. Gaps narrower than
        // the step can be missed.
        private object ScanReach(ReachContext c, JObject scan, double[] reference)
        {
            var q = (scan["q"] as JArray)?.Select(v => (double)v).ToArray() ?? throw new Exception("scan.q [q1..q4] required");
            double zMin = (double?)scan["zMin"] ?? throw new Exception("scan.zMin required");
            double zMax = (double?)scan["zMax"] ?? throw new Exception("scan.zMax required");
            double step = (double?)scan["step"] ?? 10.0;
            double tol = (double?)scan["tolerance"] ?? 1.0;
            if (zMax <= zMin) throw new Exception("scan.zMax must be greater than zMin");
            if (step <= 0 || tol <= 0) throw new Exception("scan.step and scan.tolerance must be > 0");
            var positions = scan["positions"] as JArray ?? throw new Exception("scan.positions [{x,y}] required");

            var rows = new List<object>();
            foreach (var pos in positions)
            {
                double x = (double)pos["x"], y = (double)pos["y"];
                var refJ = reference;
                Func<double, ReachResult> at = z =>
                {
                    var r = ReachAt(c, PoseMatrix(x, y, z, q, "scan"), refJ);
                    if (r.Reachable) refJ = r.Joints;   // follow the arm along the line
                    return r;
                };

                var zs = new List<double>();
                for (double z = zMin; z < zMax - 1e-9; z += step) zs.Add(z);
                zs.Add(zMax);
                var ok = zs.Select(z => at(z).Reachable).ToArray();

                // Refine a boundary between za (state sa) and zb.
                Func<double, double, bool, double> refine = (za, zb, sa) =>
                {
                    while (Math.Abs(zb - za) > tol)
                    {
                        var zm = (za + zb) / 2;
                        if (at(zm).Reachable == sa) za = zm; else zb = zm;
                    }
                    return za; // last Z with state sa
                };

                var intervals = new List<double[]>();
                double? start = ok[0] ? zMin : (double?)null;
                for (int i = 1; i < zs.Count; i++)
                {
                    if (ok[i] == ok[i - 1]) continue;
                    if (ok[i]) start = refine(zs[i], zs[i - 1], true);            // entering: lowest reachable
                    else { intervals.Add(new[] { Math.Round(start.Value, 1), Math.Round(refine(zs[i - 1], zs[i], true), 1) }); start = null; }
                }
                if (start != null) intervals.Add(new[] { Math.Round(start.Value, 1), zMax });

                var row = new Dictionary<string, object>
                {
                    ["x"] = x, ["y"] = y,
                    ["radiusFromWobjOrigin"] = Math.Round(Math.Sqrt(x * x + y * y), 1),
                    ["reachableIntervals"] = intervals,
                };
                if (intervals.Count > 0)
                {
                    var top = intervals.Last()[1];
                    row["zMaxReachable"] = top;
                    if (top >= zMax) row["note"] = "reachable up to zMax: raise zMax to find the real limit";
                    else
                    {
                        var below = at(top);
                        row["atZMax"] = ReachJson(c, below);
                        var above = ReachAt(c, PoseMatrix(x, y, top + tol, q, "scan"), refJ);
                        row["aboveZMax"] = new { z = Math.Round(top + tol, 1), reason = above.Reason };
                        // The IK only says "no solution" above zMax; an axis sitting on its limit at zMax is the cause.
                        if (below.Reachable && below.LimitingJoint >= 0 && below.LimitingMargin < 0.5)
                        {
                            var i = below.LimitingJoint;
                            var k = K(c, i);
                            var v = below.Joints[i];
                            var lim = (v - below.Mins[i]) < (below.Maxs[i] - v) ? below.Mins[i] : below.Maxs[i];
                            row["limitedBy"] = "axis " + (i + 1) + " at its limit (" + Math.Round(lim * k, 3) + ")";
                        }
                    }
                }
                else row["zMaxReachable"] = null;
                rows.Add(row);
            }
            return rows;
        }
    }
}
