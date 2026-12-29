#!/usr/bin/env python3
"""Google OR-Tools priority-weighted VRP route optimizer for SankatSaathi repair crews."""
import json
import math
import sys

def haversine_km(a, b):
    r = 6371.0
    lat1, lon1, lat2, lon2 = map(math.radians, [a["lat"], a["lng"], b["lat"], b["lng"]])
    dlat, dlon = lat2 - lat1, lon2 - lon1
    h = min(1.0, max(0.0, math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2))
    return 2 * r * math.asin(math.sqrt(h))

def main():
    from ortools.constraint_solver import routing_enums_pb2, pywrapcp
    payload = json.load(sys.stdin)
    depot = payload["depot"]
    stops = payload["stops"]
    nodes = [depot] + stops
    n = len(nodes)

    dist_m = [[0] * n for _ in range(n)]
    for i in range(n):
        for j in range(n):
            if i == j:
                continue
            # Open-path routing: returning to depot costs 0 so distance matches open crew path
            if j == 0:
                dist_m[i][j] = 0
            else:
                dist_m[i][j] = int(round(haversine_km(nodes[i], nodes[j]) * 1000))

    manager = pywrapcp.RoutingIndexManager(n, 1, 0)
    routing = pywrapcp.RoutingModel(manager)

    def dist_cb(from_idx, to_idx):
        return dist_m[manager.IndexToNode(from_idx)][manager.IndexToNode(to_idx)]

    cb_idx = routing.RegisterTransitCallback(dist_cb)
    routing.SetArcCostEvaluatorOfAllVehicles(cb_idx)

    routing.AddDimension(cb_idx, 0, 5000000, True, "Distance")
    dist_dim = routing.GetDimensionOrDie("Distance")
    for idx_node in range(1, n):
        p = float(nodes[idx_node].get("priority_weight", 1.0))
        r_idx = manager.NodeToIndex(idx_node)
        # Mild soft upper bound keeps hazard ordering strong without completely ignoring distance
        dist_dim.SetCumulVarSoftUpperBound(r_idx, 0, int(round(p * 2)))

    params = pywrapcp.DefaultRoutingSearchParameters()
    params.first_solution_strategy = routing_enums_pb2.FirstSolutionStrategy.PATH_CHEAPEST_ARC
    params.local_search_metaheuristic = routing_enums_pb2.LocalSearchMetaheuristic.GUIDED_LOCAL_SEARCH
    params.time_limit.seconds = 2

    sol = routing.SolveWithParameters(params)
    if not sol:
        print(json.dumps({"ok": False, "error": "no_solution"}))
        return

    order = []
    idx = routing.Start(0)
    while not routing.IsEnd(idx):
        node = manager.IndexToNode(idx)
        if node > 0:
            order.append(stops[node - 1]["id"])
        idx = sol.Value(routing.NextVar(idx))

    print(json.dumps({"ok": len(order) == len(stops), "solver": "google_ortools_vrp", "order": order}))

if __name__ == "__main__":
    main()
