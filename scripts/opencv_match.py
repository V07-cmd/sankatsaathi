#!/usr/bin/env python3
"""OpenCV ORB + RANSAC homography matcher for Ghost Camera spot verification."""
import json
import sys

def main():
    if len(sys.argv) < 3:
        print(json.dumps({"ok": False, "error": "usage: opencv_match.py <orig_img> <new_img>"}))
        return
    import cv2
    import numpy as np

    img1 = cv2.imread(sys.argv[1], cv2.IMREAD_GRAYSCALE)
    img2 = cv2.imread(sys.argv[2], cv2.IMREAD_GRAYSCALE)
    if img1 is None or img2 is None:
        print(json.dumps({"ok": False, "error": "could not read image"}))
        return

    orb = cv2.ORB_create(nfeatures=1000)
    kp1, des1 = orb.detectAndCompute(img1, None)
    kp2, des2 = orb.detectAndCompute(img2, None)
    if des1 is None or des2 is None or len(kp1) < 12 or len(kp2) < 12:
        print(json.dumps({"ok": True, "matcher": "opencv_orb_ransac", "same_spot": False, "inliers": 0, "score": 0.0}))
        return

    bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=False)
    matches = bf.knnMatch(des1, des2, k=2)
    good = [m for pair in matches if len(pair) == 2 for m, n in [pair] if m.distance < 0.75 * n.distance]
    if len(good) < 8:
        print(json.dumps({"ok": True, "matcher": "opencv_orb_ransac", "same_spot": False, "inliers": 0, "good_matches": len(good), "score": 0.0}))
        return

    src_pts = np.float32([kp1[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
    dst_pts = np.float32([kp2[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
    H, mask = cv2.findHomography(src_pts, dst_pts, cv2.RANSAC, 5.0)
    inliers = int(mask.ravel().sum()) if mask is not None else 0
    # Sanity-check homography determinant to reject degenerate/collinear collapses
    det_ok = H is not None and 0.05 < abs(float(np.linalg.det(H[:2, :2]))) < 20.0
    score = round(inliers / max(len(good), 1), 3)
    print(json.dumps({
        "ok": True,
        "matcher": "opencv_orb_ransac",
        "good_matches": len(good),
        "inliers": inliers,
        "score": score,
        "homography_valid": bool(det_ok),
        "same_spot": bool(det_ok and inliers >= 18 and score >= 0.35)
    }))

if __name__ == "__main__":
    main()
