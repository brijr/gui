O=typed/old/src; N=src; run() { bun --preload ./tests/electron-stand-in.ts typed/disk.ts "$@"; }
sudo apt-get update -qq; for p in fuse3 libfuse2t64 nfs-kernel-server nfs-common; do sudo apt-get install -y -qq $p > apt.log 2>&1 || tail -2 apt.log; done
pip3 install --break-system-packages -q fusepy; sudo modprobe nfsd || sudo apt-get install -y -qq linux-modules-extra-$(uname -r) > /dev/null
for s in 0.02; do d=$RUNNER_TEMP/slow$s; mkdir -p $d.real $d; python3 typed/slowfs.py $d.real $d $s & sleep 2; echo "each read and write $s s"; run hold $d $O $N; fusermount3 -u $d; done
# A real network drive, the network slowed down
sudo mkdir -p /srv/nfs /mnt/nfs && sudo chmod 777 /srv/nfs && echo '/srv/nfs 127.0.0.1(rw,sync,no_subtree_check,no_root_squash,insecure)' | sudo tee /etc/exports > /dev/null
sudo systemctl restart nfs-kernel-server && sudo mount -t nfs -o vers=4 127.0.0.1:/srv/nfs /mnt/nfs && { sudo tc qdisc add dev lo root netem delay 25ms; run hold /mnt/nfs $O $N; sudo tc qdisc del dev lo root; } || echo "no nfs here"
bash typed/hammer.sh
